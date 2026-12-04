import fs from 'node:fs';
import { createError, defineEventHandler, readBody } from 'h3';
import {
    atomicWriteFileSync,
    isValidStudioMascotId,
    resolveUserSlotRigPaths,
    syncMascotConfigSlotRig,
    validateSlotRigManifest,
} from '../../utils/mascot-studio-service';

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const body = await readBody<{ mascotId?: unknown; manifest?: unknown }>(event);
    const mascotId = typeof body?.mascotId === 'string' ? body.mascotId.trim() : '';
    if (!isValidStudioMascotId(mascotId)) {
        throw createError({ statusCode: 400, message: 'マスコット ID が無効です。' });
    }

    const manifest = validateSlotRigManifest(body?.manifest);
    const paths = resolveUserSlotRigPaths(userId, mascotId);
    if (!fs.existsSync(paths.mascotDir)) {
        throw createError({ statusCode: 404, message: '指定したマスコットが見つかりません。' });
    }

    atomicWriteFileSync(paths.manifestPath, JSON.stringify(manifest, null, 4));
    syncMascotConfigSlotRig(userId, mascotId, manifest);

    return {
        success: true,
        mascotId,
        manifest,
        savedAt: new Date().toISOString(),
    };
});
