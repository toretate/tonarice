import { createError, defineEventHandler, getRouterParam } from 'h3';
import { cancelStudioJob } from '../../../utils/mascot-studio-jobs';

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const jobId = getRouterParam(event, 'jobId') ?? event.context.params?.jobId ?? '';
    const job = cancelStudioJob(userId, String(jobId).trim());
    return { success: true, job };
});
