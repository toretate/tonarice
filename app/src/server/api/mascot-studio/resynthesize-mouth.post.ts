import fs from 'node:fs';
import { createError, defineEventHandler, readBody } from 'h3';
import {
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

    const body = await readBody<{ mascotId?: unknown; emotionId?: unknown; includeClose?: unknown }>(event);
    const mascotId = typeof body?.mascotId === 'string' ? body.mascotId.trim() : '';
    const emotionId = typeof body?.emotionId === 'string' ? body.emotionId.trim() : '';
    const includeClose = body?.includeClose !== false;

    if (!isValidStudioMascotId(mascotId) || !isValidSlotId(emotionId)) {
        throw createError({ statusCode: 400, message: 'マスコット ID または感情 ID が無効です。' });
    }

    const paths = resolveUserSlotRigPaths(userId, mascotId);
    if (!fs.existsSync(paths.manifestPath)) {
        throw createError({ statusCode: 404, message: 'スロットリグがまだ作成されていません。' });
    }

    const cliArgs = ['resynthesize-mouth', '--rig-dir', paths.rigDir, '--emotion', emotionId];
    if (!includeClose) {
        cliArgs.push('--no-include-close');
    }

    const cliResult = await runSlotStudioCli(cliArgs);
    const payload = readSlotRigPayload(userId, mascotId);
    if (payload.manifest) {
        syncMascotConfigSlotRig(userId, mascotId, payload.manifest);
    }
    return {
        ...payload,
        updatedRegions: Array.isArray(cliResult.updatedRegions) ? cliResult.updatedRegions : [],
    };
});
