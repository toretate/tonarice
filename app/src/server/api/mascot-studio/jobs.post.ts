import fs from 'node:fs';
import path from 'node:path';
import { createError, defineEventHandler, readBody, setResponseStatus } from 'h3';
import {
    type StudioJobKind,
    resolveDefaultEnvFile,
    startStudioJob,
} from '../../utils/mascot-studio-jobs';
import {
    isValidSlotId,
    isValidStudioMascotId,
    resolveUserSlotRigPaths,
} from '../../utils/mascot-studio-service';
import { resolveMascotPath } from '../../utils/paths';

const ALLOWED_KINDS = new Set<StudioJobKind>(['generate-base', 'generate-emotion', 'generate-action', 'reextract-emotions', 'reextract-actions']);
const ALLOWED_PROVIDERS = new Set(['gemini', 'local']);
const ALLOWED_STYLES = new Set(['auto', 'humanoid', 'nonhuman_crt']);
const MODEL_RE = /^[a-zA-Z0-9._:/-]{1,100}$/;

interface JobPostBody {
    mascotId?: unknown;
    kind?: unknown;
    provider?: unknown;
    style?: unknown;
    emotionId?: unknown;
    emotionIds?: unknown;
    actionId?: unknown;
    actionIds?: unknown;
    label?: unknown;
    prompt?: unknown;
    mouthSet?: unknown;
    model?: unknown;
    sourceImagePath?: unknown;
}

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const body = await readBody<JobPostBody>(event);
    const mascotId = typeof body?.mascotId === 'string' ? body.mascotId.trim() : '';
    const kind = typeof body?.kind === 'string' ? body.kind.trim() as StudioJobKind : '' as StudioJobKind;
    const provider = typeof body?.provider === 'string' && body.provider.trim()
        ? body.provider.trim()
        : (kind === 'generate-base' ? 'local' : 'gemini');
    const style = typeof body?.style === 'string' && body.style.trim() ? body.style.trim() : 'auto';
    const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 60) : '';
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim().slice(0, 600) : '';
    const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : '';

    if (!isValidStudioMascotId(mascotId)) {
        throw createError({ statusCode: 400, message: 'マスコット ID が無効です。' });
    }
    if (!ALLOWED_KINDS.has(kind)) {
        throw createError({ statusCode: 400, message: '未対応のジョブ種別です。' });
    }
    if (!ALLOWED_PROVIDERS.has(provider)) {
        throw createError({ statusCode: 400, message: '未対応の生成エンジンです。' });
    }
    if (!ALLOWED_STYLES.has(style)) {
        throw createError({ statusCode: 400, message: 'キャラクター種別が不正です。' });
    }
    if (model && !MODEL_RE.test(model)) {
        throw createError({ statusCode: 400, message: 'モデル名指定が不正です。' });
    }

    const paths = resolveUserSlotRigPaths(userId, mascotId);
    if (!fs.existsSync(paths.mascotConfigPath)) {
        throw createError({ statusCode: 404, message: '指定したマスコットが見つかりません。' });
    }

    const isReextract = kind === 'reextract-emotions' || kind === 'reextract-actions';
    const envFile = !isReextract && provider === 'gemini' ? resolveDefaultEnvFile() : undefined;
    let cliArgs: string[] = [];
    let initialProgress = 'AI 生成ジョブを開始しました…';

    if (kind === 'generate-base') {
        const config = JSON.parse(fs.readFileSync(paths.mascotConfigPath, 'utf8')) as {
            avatar?: string;
            currentOutfitId?: string;
            assets?: { outfits?: Array<{ id?: string; path?: string }> };
        };
        const reqPath = typeof body?.sourceImagePath === 'string' ? body.sourceImagePath.trim() : '';
        const outfits = config.assets?.outfits ?? [];
        const activeOutfit = outfits.find((o) => o.id === config.currentOutfitId) ?? outfits[0];
        const targetRel = reqPath || activeOutfit?.path || config.avatar || '';
        const cleanRel = targetRel.split(/[?#]/, 1)[0];
        const expectedPrefix = `/mascots/users/${userId}/${mascotId}/`;

        cliArgs = ['generate-base', '--rig-dir', paths.rigDir, '--style', style, '--provider', provider];
        if (cleanRel) {
            if (!cleanRel.startsWith(expectedPrefix)) {
                throw createError({ statusCode: 400, message: '立ち絵画像パスがマスコット所有範囲外です。' });
            }
            const absImg = path.resolve(resolveMascotPath(cleanRel));
            const rel = path.relative(paths.mascotDir, absImg);
            if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(absImg)) {
                throw createError({ statusCode: 404, message: '元の立ち絵 PNG ファイルが見つかりません。' });
            }
            cliArgs.push('--base-image', absImg);
        } else if (!fs.existsSync(paths.manifestPath)) {
            throw createError({ statusCode: 404, message: '立ち絵または既存スロットリグが見つかりません。' });
        }
        initialProgress = 'のっぺらぼうベースと初期スロットを生成しています…';
    } else if (kind === 'reextract-emotions') {
        const { emotionId, emotionIds } = body || {};
        if (emotionIds !== undefined && (!Array.isArray(emotionIds) || emotionIds.length === 0 || emotionId !== undefined)) {
            throw createError({ statusCode: 400, message: '再抽出する感情 ID が不正です。' });
        }
        const targets = emotionIds ?? (emotionId === undefined ? [] : [emotionId]);
        const ids = new Set<string>();
        for (const id of targets) {
            if (typeof id !== 'string' || !isValidSlotId(id.trim())) {
                throw createError({ statusCode: 400, message: '再抽出する感情 ID が不正です。' });
            }
            ids.add(id.trim());
        }
        if (!fs.existsSync(paths.manifestPath)) {
            throw createError({ statusCode: 404, message: '先に Step 1 でスロットリグを初期化してください。' });
        }
        cliArgs = ['reextract-emotions', '--rig-dir', paths.rigDir];
        for (const id of ids) cliArgs.push('--emotion', id);
        initialProgress = '保存済み AI 画像からパーツを再抽出しています…';
    } else if (kind === 'reextract-actions') {
        const { actionId, actionIds } = body || {};
        if (actionIds !== undefined && (!Array.isArray(actionIds) || actionIds.length === 0 || actionId !== undefined)) {
            throw createError({ statusCode: 400, message: '再登録するアクション ID が不正です。' });
        }
        const targets = (actionIds ?? (actionId === undefined ? [] : [actionId])) as unknown[];
        const ids = new Set<string>();
        for (const id of targets) {
            if (typeof id !== 'string' || !isValidSlotId(id.trim())) {
                throw createError({ statusCode: 400, message: '再登録するアクション ID が不正です。' });
            }
            ids.add(id.trim());
        }
        if (!fs.existsSync(paths.manifestPath)) {
            throw createError({ statusCode: 404, message: '先に Step 1 でスロットリグを初期化してください。' });
        }
        cliArgs = ['reextract-actions', '--rig-dir', paths.rigDir];
        for (const id of ids) cliArgs.push('--action', id);
        initialProgress = '保存済みアクション画像から再登録しています…';
    } else if (kind === 'generate-emotion') {
        if (!fs.existsSync(paths.manifestPath)) {
            throw createError({ statusCode: 404, message: '先に Step 1 でスロットリグを初期化してください。' });
        }
        const emotionId = typeof body?.emotionId === 'string' ? body.emotionId.trim() : '';
        if (!isValidSlotId(emotionId)) {
            throw createError({ statusCode: 400, message: '感情 ID が不正です。' });
        }
        cliArgs = ['generate-emotion', '--rig-dir', paths.rigDir, '--emotion', emotionId, '--provider', provider];
        if (label) cliArgs.push('--label', label);
        if (prompt) cliArgs.push('--prompt', prompt);
        initialProgress = `感情 '${emotionId}' の 5 パーツを生成しています…`;
    } else {
        if (!fs.existsSync(paths.manifestPath)) {
            throw createError({ statusCode: 404, message: '先に Step 1 でスロットリグを初期化してください。' });
        }
        const actionId = typeof body?.actionId === 'string' ? body.actionId.trim() : '';
        const mouthSet = typeof body?.mouthSet === 'string' && body.mouthSet.trim() ? body.mouthSet.trim() : 'auto';
        if (!isValidSlotId(actionId)) {
            throw createError({ statusCode: 400, message: 'アクション ID が不正です。' });
        }
        if (mouthSet !== 'auto' && !isValidSlotId(mouthSet)) {
            throw createError({ statusCode: 400, message: 'mouthSet 指定が不正です。' });
        }
        cliArgs = [
            'generate-action',
            '--rig-dir',
            paths.rigDir,
            '--action',
            actionId,
            '--mouth-set',
            mouthSet,
            '--provider',
            provider,
        ];
        if (label) cliArgs.push('--label', label);
        if (prompt) cliArgs.push('--prompt', prompt);
        initialProgress = `アクション '${actionId}' を生成・顔ロック整列しています…`;
    }

    if (!isReextract && model) cliArgs.push('--model', model);
    if (envFile) cliArgs.push('--env-file', envFile);

    const job = startStudioJob({
        userId,
        mascotId,
        kind,
        cliArgs,
        initialProgress,
    });
    setResponseStatus(event, 202);
    return { success: true, job };
});
