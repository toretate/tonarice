import { createError, defineEventHandler, getQuery } from 'h3';
import { isValidStudioMascotId, readSlotRigPayload } from '../../utils/mascot-studio-service';

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const query = getQuery(event);
    const mascotId = typeof query.mascotId === 'string' ? query.mascotId.trim() : '';
    if (!isValidStudioMascotId(mascotId)) {
        throw createError({ statusCode: 400, message: 'マスコット ID が無効です。' });
    }

    return readSlotRigPayload(userId, mascotId);
});
