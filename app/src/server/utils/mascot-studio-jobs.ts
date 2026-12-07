import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createError } from 'h3';
import {
    readSlotRigPayload,
    syncMascotConfigSlotRig,
} from './mascot-studio-service';
import { APP_ROOT, PYTHON_DIR } from './paths';

export type StudioJobKind =
    | 'generate-base'
    | 'generate-emotion'
    | 'generate-action'
    | 'generate-motion-action'
    | 'reextract-emotions'
    | 'reextract-actions';
export type StudioJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface StudioJobRecord {
    id: string;
    userId: string;
    mascotId: string;
    kind: StudioJobKind;
    status: StudioJobStatus;
    progressText: string;
    createdAt: string;
    updatedAt: string;
    result?: ReturnType<typeof readSlotRigPayload>;
    error?: string;
}

export interface StudioJobExecutionHandle {
    cancel: () => void;
}

export type StudioJobRunner = (
    args: string[],
    callbacks: {
        onProgress: (text: string) => void;
        onComplete: (exitCode: number, stdout: string, stderr: string) => void;
        onError: (err: Error) => void;
    },
) => StudioJobExecutionHandle;

const JOB_ID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_FINISHED_JOBS = 50;
const FINISHED_JOB_TTL_MS = 60 * 60 * 1000;
const DEFAULT_JOB_TIMEOUT_MS = 15 * 60 * 1000;
const CANCEL_KILL_GRACE_MS = 5_000;

interface InternalJobEntry {
    record: StudioJobRecord;
    handle?: StudioJobExecutionHandle;
    cancelled: boolean;
    processActive: boolean;
}

const jobStore = new Map<string, InternalJobEntry>();
let customRunnerForTest: StudioJobRunner | null = null;
let timeoutMsOverrideForTest: number | null = null;

/** ログやエラー文字列から API キー等の秘密情報をマスクする。 */
export function sanitizeSecretText(text: string): string {
    return String(text || '')
        .replace(/AIza[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
        .replace(/sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]');
}

/** テスト時にサブプロセス実行差し替え用ランナーを設定する。 */
export function setStudioJobRunnerForTest(runner: StudioJobRunner | null): void {
    customRunnerForTest = runner;
}

/** テスト時にサブプロセスタイムアウト時間を上書き設定する。 */
export function setStudioJobTimeoutMsForTest(timeoutMs: number | null): void {
    timeoutMsOverrideForTest = timeoutMs;
}

/** テスト用にジョブストアを初期化する。 */
export function clearStudioJobsForTest(): void {
    for (const entry of jobStore.values()) {
        entry.handle?.cancel();
    }
    jobStore.clear();
}

/** 終了済みジョブを TTL と最大件数で整理する。 */
function pruneFinishedJobs(): void {
    const now = Date.now();
    const finished: Array<[string, number]> = [];
    for (const [id, entry] of jobStore.entries()) {
        const st = entry.record.status;
        if (st === 'queued' || st === 'running') continue;
        const ts = Date.parse(entry.record.updatedAt) || now;
        if (now - ts > FINISHED_JOB_TTL_MS) {
            jobStore.delete(id);
            continue;
        }
        finished.push([id, ts]);
    }
    if (finished.length > MAX_FINISHED_JOBS) {
        finished.sort((a, b) => a[1] - b[1]);
        const removeCount = finished.length - MAX_FINISHED_JOBS;
        for (let i = 0; i < removeCount; i++) {
            jobStore.delete(finished[i][0]);
        }
    }
}

/** デフォルトの Python CLI サブプロセスランナー。 */
const defaultProcessRunner: StudioJobRunner = (args, callbacks) => {
    const pythonBin = process.env.MASCOT_STUDIO_PYTHON
        ?? path.join(PYTHON_DIR, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');

    const child = spawn(pythonBin, ['-m', 'mascot_studio.slot_cli', ...args], {
        cwd: PYTHON_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let stderrLineBuf = '';
    let timedOut = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateChild = () => {
        if (!child.killed && child.exitCode === null && child.signalCode === null) {
            child.kill();
        }
        if (!killEscalationTimer) {
            killEscalationTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    try {
                        child.kill('SIGKILL');
                    } catch {
                        // プロセス終了済み等の例外は無視
                    }
                }
            }, CANCEL_KILL_GRACE_MS);
        }
    };

    const cleanupTimers = () => {
        clearTimeout(timeoutTimer);
        if (killEscalationTimer) {
            clearTimeout(killEscalationTimer);
            killEscalationTimer = null;
        }
    };

    const timeoutMs = timeoutMsOverrideForTest ?? DEFAULT_JOB_TIMEOUT_MS;
    const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
    });

    child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderrBuf += text;
        stderrLineBuf += text;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() ?? '';
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (line.startsWith('[progress]')) {
                callbacks.onProgress(sanitizeSecretText(line.slice('[progress]'.length).trim()));
            }
        }
    });

    child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        callbacks.onError(err);
    });

    child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (timedOut) {
            callbacks.onError(new Error('AI 生成ジョブがタイムアウトしました。'));
            return;
        }
        callbacks.onComplete(code ?? 1, stdoutBuf, stderrBuf);
    });

    return {
        cancel: terminateChild,
    };
};

/** クライアント返却用の安全なジョブレコード複製を返す。 */
function cloneRecord(record: StudioJobRecord): StudioJobRecord {
    return { ...record };
}

/** 環境設定ファイル (.env.local) が存在すればそのパスを返す。 */
export function resolveDefaultEnvFile(): string | undefined {
    const candidate = path.join(APP_ROOT, '.env.local');
    return fs.existsSync(candidate) ? candidate : undefined;
}

/** 非同期 AI 生成ジョブを開始し、初期ジョブレコードを返す。 */
export function startStudioJob(options: {
    userId: string;
    mascotId: string;
    kind: StudioJobKind;
    cliArgs: string[];
    initialProgress: string;
}): StudioJobRecord {
    pruneFinishedJobs();

    // 同一ユーザーの同一マスコットに対する多重実行を、実際のプロセス終了まで防止する
    for (const entry of jobStore.values()) {
        if (
            entry.record.userId === options.userId
            && entry.record.mascotId === options.mascotId
            && entry.processActive
        ) {
            throw createError({
                statusCode: 409,
                message: 'このマスコットでは別の AI 生成ジョブが実行中です。完了または終了後に再試行してください。',
            });
        }
    }

    const nowIso = new Date().toISOString();
    const record: StudioJobRecord = {
        id: crypto.randomUUID(),
        userId: options.userId,
        mascotId: options.mascotId,
        kind: options.kind,
        status: 'running',
        progressText: options.initialProgress,
        createdAt: nowIso,
        updatedAt: nowIso,
    };

    const entry: InternalJobEntry = { record, cancelled: false, processActive: true };
    jobStore.set(record.id, entry);

    const runner = customRunnerForTest ?? defaultProcessRunner;
    console.log(`[MascotStudioJob] Start id=${record.id} kind=${record.kind} mascot=${record.mascotId}`);

    entry.handle = runner(options.cliArgs, {
        onProgress: (text) => {
            if (entry.cancelled || record.status !== 'running') return;
            record.progressText = text || record.progressText;
            record.updatedAt = new Date().toISOString();
        },
        onError: (err) => {
            entry.processActive = false;
            if (entry.cancelled) return;
            record.status = 'failed';
            record.error = sanitizeSecretText(err.message || 'サブプロセスの起動に失敗しました。');
            record.updatedAt = new Date().toISOString();
        },
        onComplete: (exitCode, stdout, stderr) => {
            entry.processActive = false;
            if (entry.cancelled) return;
            if (exitCode === 0) {
                try {
                    const payload = readSlotRigPayload(options.userId, options.mascotId);
                    if (payload.manifest) {
                        syncMascotConfigSlotRig(options.userId, options.mascotId, payload.manifest);
                    }
                    record.result = payload;
                    record.status = 'succeeded';
                    record.progressText = '完了しました。';
                    record.updatedAt = new Date().toISOString();
                    return;
                } catch (err) {
                    record.status = 'failed';
                    record.error = sanitizeSecretText(
                        err instanceof Error ? err.message : '生成結果の読み込みに失敗しました。',
                    );
                    record.updatedAt = new Date().toISOString();
                    return;
                }
            }

            let errMsg = 'AI 生成処理に失敗しました。';
            const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
            if (lines.length > 0) {
                try {
                    const parsed = JSON.parse(lines[lines.length - 1]) as { message?: string };
                    if (parsed?.message) {
                        errMsg = String(parsed.message);
                    }
                } catch {
                    // JSON でなければ stderr にフォールバック
                }
            }
            if (errMsg === 'AI 生成処理に失敗しました。' && stderr.trim()) {
                const lastErr = stderr.trim().split(/\r?\n/).slice(-1)[0] ?? '';
                if (lastErr) errMsg = lastErr;
            }
            record.status = 'failed';
            record.error = sanitizeSecretText(errMsg);
            record.updatedAt = new Date().toISOString();
        },
    });

    return cloneRecord(record);
}

/** 指定ユーザーが所有するジョブ状態を取得する。 */
export function getStudioJob(userId: string, jobId: string): StudioJobRecord {
    if (!JOB_ID_RE.test(jobId)) {
        throw createError({ statusCode: 400, message: 'ジョブ ID の形式が不正です。' });
    }
    const entry = jobStore.get(jobId);
    if (!entry || entry.record.userId !== userId) {
        throw createError({ statusCode: 404, message: '指定したジョブが見つかりません。' });
    }
    return cloneRecord(entry.record);
}

/** 指定ユーザーが所有する実行中ジョブをキャンセルする。 */
export function cancelStudioJob(userId: string, jobId: string): StudioJobRecord {
    if (!JOB_ID_RE.test(jobId)) {
        throw createError({ statusCode: 400, message: 'ジョブ ID の形式が不正です。' });
    }
    const entry = jobStore.get(jobId);
    if (!entry || entry.record.userId !== userId) {
        throw createError({ statusCode: 404, message: '指定したジョブが見つかりません。' });
    }
    if (entry.record.status === 'queued' || entry.record.status === 'running') {
        entry.cancelled = true;
        entry.record.status = 'cancelled';
        entry.record.progressText = 'キャンセルしました。';
        entry.record.updatedAt = new Date().toISOString();
        entry.handle?.cancel();
    }
    return cloneRecord(entry.record);
}
