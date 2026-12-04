import fs from 'node:fs';
import path from 'node:path';
import { createError, defineEventHandler, getHeader, readBody, readMultipartFormData } from 'h3';
import { resolveMascotPath } from '../../utils/paths';
import {
    MAX_STUDIO_UPLOAD_BYTES,
    atomicWriteFileSync,
    isPngBuffer,
    isValidStudioMascotId,
    readSlotRigPayload,
    resolveUserSlotRigPaths,
    runSlotStudioCli,
    syncMascotConfigSlotRig,
    validateSlotRigManifest,
} from '../../utils/mascot-studio-service';

function extractContentType(event: Parameters<typeof getHeader>[0]): string {
    const viaH3 = typeof getHeader === 'function' ? getHeader(event, 'content-type') : undefined;
    const viaWebHeaders = typeof event.headers?.get === 'function' ? event.headers.get('content-type') : undefined;
    return String(viaH3 ?? viaWebHeaders ?? '').toLowerCase();
}

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const contentType = extractContentType(event);

    // 1. multipart/form-data: ローカルバンドル (slot_rig.json + character_sheet.png) をインポート・Publish
    if (contentType.includes('multipart/form-data')) {
        const parts = await readMultipartFormData(event);
        const field = (name: string) => parts?.find((p) => p.name === name)?.data.toString('utf8') ?? '';
        const mascotId = field('mascotId').trim();
        if (!isValidStudioMascotId(mascotId)) {
            throw createError({ statusCode: 400, message: 'マスコット ID が無効です。' });
        }

        const paths = resolveUserSlotRigPaths(userId, mascotId);
        if (!fs.existsSync(paths.mascotConfigPath)) {
            throw createError({ statusCode: 404, message: '指定したマスコットが見つかりません。' });
        }

        const manifestRawText = field('manifest').trim();
        let parsedManifest: unknown;
        try {
            parsedManifest = JSON.parse(manifestRawText);
        } catch {
            throw createError({ statusCode: 400, message: 'manifest JSON の構文が不正です。' });
        }
        const manifest = validateSlotRigManifest(parsedManifest);
        const sheetImagePart = parts?.find((p) => p.name === 'sheetImage');
        if (!sheetImagePart || !isPngBuffer(sheetImagePart.data)) {
            throw createError({ statusCode: 400, message: 'character_sheet.png (PNG) を指定してください。' });
        }
        if (sheetImagePart.data.length > MAX_STUDIO_UPLOAD_BYTES) {
            throw createError({ statusCode: 413, message: 'パーツシート画像は 25 MiB 以下にしてください。' });
        }

        const normalizedManifest: Record<string, unknown> = {
            ...manifest,
            format: 'tonarice_slot_rig_v1',
            sheetImage: 'character_sheet.png',
        };

        fs.mkdirSync(paths.rigDir, { recursive: true });
        atomicWriteFileSync(paths.sheetImagePath, sheetImagePart.data);
        atomicWriteFileSync(paths.manifestPath, JSON.stringify(normalizedManifest, null, 4));
        // 既存キャッシュと新シートの齟齬を防ぐため parts/ はリセットする
        fs.rmSync(path.join(paths.rigDir, 'parts'), { recursive: true, force: true });
        syncMascotConfigSlotRig(userId, mascotId, normalizedManifest);

        return readSlotRigPayload(userId, mascotId);
    }

    // 2. JSON: 既存マスコットの立ち絵 PNG から最小スロットリグを初期化
    const body = await readBody<{ mascotId?: unknown; sourceImagePath?: unknown }>(event);
    const mascotId = typeof body?.mascotId === 'string' ? body.mascotId.trim() : '';
    if (!isValidStudioMascotId(mascotId)) {
        throw createError({ statusCode: 400, message: 'マスコット ID が無効です。' });
    }

    const paths = resolveUserSlotRigPaths(userId, mascotId);
    if (!fs.existsSync(paths.mascotConfigPath)) {
        throw createError({ statusCode: 404, message: '指定したマスコットが見つかりません。' });
    }

    const mascotConfig = JSON.parse(fs.readFileSync(paths.mascotConfigPath, 'utf8')) as {
        name?: string;
        avatar?: string;
        currentOutfitId?: string;
        assets?: { outfits?: Array<{ id?: string; path?: string }> };
    };
    const requestedPath = typeof body?.sourceImagePath === 'string' ? body.sourceImagePath.trim() : '';
    const outfits = mascotConfig.assets?.outfits ?? [];
    const activeOutfit = outfits.find((o) => o.id === mascotConfig.currentOutfitId) ?? outfits[0];
    const targetRelPath = requestedPath || activeOutfit?.path || mascotConfig.avatar || '';
    const expectedPrefix = `/mascots/users/${userId}/${mascotId}/`;
    const cleanRelPath = targetRelPath.split(/[?#]/, 1)[0];

    if (!cleanRelPath.startsWith(expectedPrefix)) {
        throw createError({ statusCode: 400, message: '立ち絵画像パスがマスコット所有範囲外です。' });
    }

    const absImagePath = path.resolve(resolveMascotPath(cleanRelPath));
    const relFromMascot = path.relative(paths.mascotDir, absImagePath);
    if (!relFromMascot || relFromMascot.startsWith('..') || path.isAbsolute(relFromMascot) || !fs.existsSync(absImagePath)) {
        throw createError({ statusCode: 404, message: '元の立ち絵 PNG ファイルが見つかりません。' });
    }

    await runSlotStudioCli([
        'init',
        '--rig-dir',
        paths.rigDir,
        '--base-image',
        absImagePath,
        '--name',
        String(mascotConfig.name || mascotId),
    ]);
    const payload = readSlotRigPayload(userId, mascotId);
    if (payload.manifest) {
        syncMascotConfigSlotRig(userId, mascotId, payload.manifest);
    }
    return payload;
});
