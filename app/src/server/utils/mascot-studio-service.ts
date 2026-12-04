import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createError } from 'h3';
import { PYTHON_DIR, resolveMascotPath } from './paths';

const execFileAsync = promisify(execFile);

const MASCOT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const REGION_NAME_RE = /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+){0,3}$/;
const SLOT_ID_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export const MAX_STUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
export const ALLOWED_EMOTION_SLOT_KINDS = new Set([
    'eye_open',
    'eye_close',
    'mouth_close',
    'mouth_open2',
    'mouth_open',
]);

export interface UserSlotRigPaths {
    mascotDir: string;
    mascotConfigPath: string;
    rigDir: string;
    manifestPath: string;
    sheetImagePath: string;
    manifestUrl: string;
    sheetImageBaseUrl: string;
}

/** マスコット ID の妥当性を検証する。 */
export function isValidStudioMascotId(value: string): boolean {
    return MASCOT_ID_RE.test(value);
}

/** リージョン名の妥当性（トラバーサル防止含む）を検証する。 */
export function isValidRegionName(value: string): boolean {
    if (!value || value.length > 80 || value.includes('..')) {
        return false;
    }
    return REGION_NAME_RE.test(value);
}

/** 感情 ID / アクション ID 等のスロット識別子を検証する。 */
export function isValidSlotId(value: string): boolean {
    return SLOT_ID_RE.test(value);
}

/** PNG マジックバイトを持つバッファか検証する。 */
export function isPngBuffer(buffer: Buffer | Uint8Array): boolean {
    if (!buffer || buffer.length < 8) {
        return false;
    }
    return Buffer.from(buffer).subarray(0, 8).equals(PNG_SIGNATURE);
}

/** ユーザーが所有するマスコット配下のパス群を解決し、境界逸脱を防ぐ。 */
export function resolveUserSlotRigPaths(userId: string, mascotId: string): UserSlotRigPaths {
    if (!isValidStudioMascotId(userId) || !isValidStudioMascotId(mascotId)) {
        throw createError({ statusCode: 400, message: 'ユーザー ID またはマスコット ID が無効です。' });
    }
    const relativeRoot = `/mascots/users/${userId}/${mascotId}`;
    const mascotDir = path.resolve(resolveMascotPath(relativeRoot));
    const rigDir = path.resolve(resolveMascotPath(`${relativeRoot}/slot_rig`));
    const rel = path.relative(mascotDir, rigDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw createError({ statusCode: 400, message: 'スロットリグ保存先パスが不正です。' });
    }
    return {
        mascotDir,
        mascotConfigPath: path.resolve(mascotDir, 'mascot_config.json'),
        rigDir,
        manifestPath: path.resolve(rigDir, 'slot_rig.json'),
        sheetImagePath: path.resolve(rigDir, 'character_sheet.png'),
        manifestUrl: `${relativeRoot}/slot_rig/slot_rig.json`,
        sheetImageBaseUrl: `${relativeRoot}/slot_rig/character_sheet.png`,
    };
}

/** 一時ファイル＋rename でファイルを原子的に書き込む（Windows の一時ロック対策リトライ付き）。 */
export function atomicWriteFileSync(targetPath: string, data: string | Buffer): void {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
    try {
        if (typeof data === 'string') {
            fs.writeFileSync(tmpPath, data, 'utf8');
        } else {
            fs.writeFileSync(tmpPath, data);
        }
        const delay = new Int32Array(new SharedArrayBuffer(4));
        for (let attempt = 1; ; attempt++) {
            try {
                fs.renameSync(tmpPath, targetPath);
                return;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code ?? '';
                if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) {
                    throw error;
                }
                Atomics.wait(delay, 0, 0, 40);
            }
        }
    } finally {
        fs.rmSync(tmpPath, { force: true });
    }
}

/** マニフェストの基本構造と全リージョン名を検証する。 */
export function validateSlotRigManifest(raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw createError({ statusCode: 400, message: 'slot_rig マニフェストは JSON オブジェクトで指定してください。' });
    }
    const obj = raw as Record<string, unknown>;
    const canvas = obj.canvas as Record<string, unknown> | undefined;
    if (!canvas || typeof canvas !== 'object' || Number(canvas.width) <= 0 || Number(canvas.height) <= 0) {
        throw createError({ statusCode: 400, message: 'canvas.width / canvas.height が不正です。' });
    }
    const regions = obj.regions as Record<string, unknown> | undefined;
    const emotions = obj.emotions as Record<string, unknown> | undefined;
    const actions = obj.actions as Record<string, unknown> | undefined;
    if (!regions || typeof regions !== 'object' || Array.isArray(regions)) {
        throw createError({ statusCode: 400, message: 'regions が不正です。' });
    }
    if (!emotions || typeof emotions !== 'object' || Array.isArray(emotions)) {
        throw createError({ statusCode: 400, message: 'emotions が不正です。' });
    }
    if (!actions || typeof actions !== 'object' || Array.isArray(actions)) {
        throw createError({ statusCode: 400, message: 'actions が不正です。' });
    }
    for (const regionKey of Object.keys(regions)) {
        if (!isValidRegionName(regionKey)) {
            throw createError({ statusCode: 400, message: `リージョン名が不正です: ${regionKey}` });
        }
    }
    return obj;
}

/** mascot_config.json が存在する場合のみ既存データを壊さずに slotRig 参照情報を同期する。 */
export function syncMascotConfigSlotRig(
    userId: string,
    mascotId: string,
    manifest: Record<string, unknown>,
): void {
    const paths = resolveUserSlotRigPaths(userId, mascotId);
    if (!fs.existsSync(paths.mascotConfigPath)) {
        return;
    }
    const existing = JSON.parse(fs.readFileSync(paths.mascotConfigPath, 'utf8')) as Record<string, unknown>;
    const sheetImage = path.basename(String(manifest.sheetImage || 'character_sheet.png'));
    const versionTag = Date.now();
    const relativeRigRoot = `/mascots/users/${userId}/${mascotId}/slot_rig`;

    const updated: Record<string, unknown> = {
        ...existing,
        slotRig: {
            format: String(manifest.format || 'tonarice_slot_rig_v1'),
            manifestPath: `${relativeRigRoot}/slot_rig.json?v=${versionTag}`,
            sheetImagePath: `${relativeRigRoot}/${sheetImage}?v=${versionTag}`,
            updatedAt: new Date().toISOString(),
        },
    };
    atomicWriteFileSync(paths.mascotConfigPath, JSON.stringify(updated, null, 4));
}

/** 現在の slot_rig 状態をクライアント返却用ペイロードへ整形する。 */
export function readSlotRigPayload(userId: string, mascotId: string) {
    const paths = resolveUserSlotRigPaths(userId, mascotId);
    if (!fs.existsSync(paths.manifestPath)) {
        return {
            success: true,
            exists: false,
            mascotId,
            manifest: null,
            sheetImageUrl: null,
            manifestUrl: null,
        };
    }

    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8')) as Record<string, unknown>;
    const version = fs.existsSync(paths.sheetImagePath)
        ? Math.trunc(fs.statSync(paths.sheetImagePath).mtimeMs)
        : Date.now();

    return {
        success: true,
        exists: true,
        mascotId,
        manifest,
        sheetImageUrl: `${paths.sheetImageBaseUrl}?v=${version}`,
        manifestUrl: `${paths.manifestUrl}?v=${version}`,
    };
}

/** python-services/mascot_studio.slot_cli をサブプロセスで実行して JSON 結果を返す。 */
export async function runSlotStudioCli(args: string[]): Promise<Record<string, unknown>> {
    const pythonBin = process.env.MASCOT_STUDIO_PYTHON
        ?? path.join(PYTHON_DIR, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');

    try {
        console.log(`[MascotStudio] Running slot_cli command: ${args[0] ?? 'unknown'}`);
        const { stdout, stderr } = await execFileAsync(
            pythonBin,
            ['-m', 'mascot_studio.slot_cli', ...args],
            {
                cwd: PYTHON_DIR,
                timeout: 60_000,
                maxBuffer: 10 * 1024 * 1024,
            },
        );
        if (stderr?.trim()) {
            console.warn(`[MascotStudio] slot_cli stderr: ${stderr.trim()}`);
        }
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        const lastLine = lines[lines.length - 1] ?? '{}';
        const parsed = JSON.parse(lastLine) as Record<string, unknown>;
        if (!parsed.success) {
            throw createError({
                statusCode: 400,
                message: String(parsed.message || 'スロットリグ処理に失敗しました。'),
            });
        }
        return parsed;
    } catch (error: unknown) {
        if (error && typeof error === 'object' && 'statusCode' in error) {
            throw error;
        }
        const errObj = error as { stdout?: string; stderr?: string; message?: string };
        const stdoutLines = (errObj.stdout || '').trim().split(/\r?\n/).filter(Boolean);
        if (stdoutLines.length > 0) {
            try {
                const errJson = JSON.parse(stdoutLines[stdoutLines.length - 1]) as Record<string, unknown>;
                if (errJson.message) {
                    throw createError({ statusCode: 400, message: String(errJson.message) });
                }
            } catch (parseErr) {
                if (parseErr && typeof parseErr === 'object' && 'statusCode' in parseErr) {
                    throw parseErr;
                }
            }
        }
        console.error('[MascotStudio] slot_cli execution failed:', errObj.message || 'unknown error');
        throw createError({
            statusCode: 500,
            message: 'スロットリグの Python 処理に失敗しました。',
        });
    }
}
