import { createError, defineEventHandler, readMultipartFormData } from 'h3';
import { isValidStudioMascotId, isValidStudioOutfitId } from '../../utils/mascot-studio-service';
import { MAX_SLOT_RIG_ZIP_BYTES, importSlotRigZipForUser } from '../../utils/slot-rig-zip';

/**
 * mascot-editor から Export した SlotAttachmentRig ZIP パッケージを検証・展開し、
 * マスコットまたは指定衣装のリグデータおよび mascot_config.json を整備する。
 */
export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const parts = await readMultipartFormData(event);
    const field = (name: string) => parts?.find((p) => p.name === name)?.data.toString('utf8').trim() ?? '';
    const mascotId = field('mascotId');
    const outfitId = field('outfitId');

    if (!isValidStudioMascotId(mascotId)) {
        throw createError({ statusCode: 400, message: 'マスコット ID が無効です。' });
    }
    if (outfitId && !isValidStudioOutfitId(outfitId)) {
        throw createError({ statusCode: 400, message: '衣装 ID が無効です。' });
    }

    const zipPart = parts?.find((p) => p.name === 'zip');
    if (!zipPart || !zipPart.data || zipPart.data.length === 0) {
        throw createError({ statusCode: 400, message: 'SlotRig ZIP ファイルを指定してください。' });
    }
    if (zipPart.data.length > MAX_SLOT_RIG_ZIP_BYTES) {
        throw createError({ statusCode: 413, message: 'ZIP ファイルサイズが上限（120 MiB）を超えています。' });
    }

    return importSlotRigZipForUser(userId, mascotId, Buffer.from(zipPart.data), outfitId || undefined);
});
