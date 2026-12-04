import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createError, defineEventHandler, readMultipartFormData } from 'h3';
import {
    ALLOWED_EMOTION_SLOT_KINDS,
    MAX_STUDIO_UPLOAD_BYTES,
    isPngBuffer,
    isValidRegionName,
    isValidSlotId,
    isValidStudioMascotId,
    readSlotRigPayload,
    resolveUserSlotRigPaths,
    runSlotStudioCli,
    syncMascotConfigSlotRig,
} from '../../utils/mascot-studio-service';

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const parts = await readMultipartFormData(event);
    const field = (name: string) => parts?.find((p) => p.name === name)?.data.toString('utf8').trim() ?? '';

    const mascotId = field('mascotId');
    const regionName = field('regionName');
    const emotionId = field('emotionId');
    const slotKind = field('slotKind');
    const actionId = field('actionId');
    const actionLabel = field('actionLabel');
    const canvasPosRaw = field('canvasPos');
    const resynthesizeMouth = field('resynthesizeMouth') === 'true' || field('resynthesizeMouth') === '1';
    const image = parts?.find((p) => p.name === 'image');

    if (!isValidStudioMascotId(mascotId)) {
        throw createError({ statusCode: 400, message: 'マスコット ID が無効です。' });
    }
    if (!isValidRegionName(regionName)) {
        throw createError({ statusCode: 400, message: 'リージョン名が無効です。' });
    }
    if (emotionId && !isValidSlotId(emotionId)) {
        throw createError({ statusCode: 400, message: '感情 ID が無効です。' });
    }
    if (slotKind && !ALLOWED_EMOTION_SLOT_KINDS.has(slotKind)) {
        throw createError({ statusCode: 400, message: 'スロット種別が無効です。' });
    }
    if (actionId && !isValidSlotId(actionId)) {
        throw createError({ statusCode: 400, message: 'アクション ID が無効です。' });
    }
    if (!image || !isPngBuffer(image.data)) {
        throw createError({ statusCode: 400, message: 'PNG 画像を指定してください。' });
    }
    if (image.data.length > MAX_STUDIO_UPLOAD_BYTES) {
        throw createError({ statusCode: 413, message: '画像は 25 MiB 以下にしてください。' });
    }

    const paths = resolveUserSlotRigPaths(userId, mascotId);
    if (!fs.existsSync(paths.manifestPath)) {
        throw createError({ statusCode: 404, message: 'スロットリグがまだ作成されていません。' });
    }

    const cliArgs = [
        'update-part',
        '--rig-dir',
        paths.rigDir,
        '--region',
        regionName,
    ];
    if (emotionId) {
        cliArgs.push('--emotion', emotionId);
    }
    if (slotKind) {
        cliArgs.push('--slot-kind', slotKind);
    }
    if (actionId) {
        cliArgs.push('--action', actionId);
    }
    if (actionLabel) {
        cliArgs.push('--action-label', actionLabel);
    }
    if (canvasPosRaw) {
        const parsedPos = JSON.parse(canvasPosRaw) as { x: number; y: number; w: number; h: number };
        const rectStr = [parsedPos.x, parsedPos.y, parsedPos.w, parsedPos.h]
            .map((v) => Math.round(Number(v)))
            .join(',');
        cliArgs.push('--canvas-pos', rectStr);
    }
    if (resynthesizeMouth) {
        cliArgs.push('--resynthesize-mouth');
    }

    const tempPngPath = path.join(os.tmpdir(), `tonarice-slot-part-${crypto.randomUUID()}.png`);
    try {
        fs.writeFileSync(tempPngPath, image.data);
        cliArgs.push('--image', tempPngPath);
        const cliResult = await runSlotStudioCli(cliArgs);
        const payload = readSlotRigPayload(userId, mascotId);
        if (payload.manifest) {
            syncMascotConfigSlotRig(userId, mascotId, payload.manifest);
        }
        return {
            ...payload,
            updatedRegions: Array.isArray(cliResult.updatedRegions) ? cliResult.updatedRegions : [regionName],
        };
    } finally {
        fs.rmSync(tempPngPath, { force: true });
    }
});
