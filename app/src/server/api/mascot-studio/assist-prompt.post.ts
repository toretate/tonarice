import { createError, defineEventHandler, readBody } from 'h3';
import { resolveDefaultEnvFile } from '../../utils/mascot-studio-jobs';
import { isValidSlotId, runSlotStudioCli } from '../../utils/mascot-studio-service';

const ALLOWED_MODES = new Set(['motion', 'pose']);
const ALLOWED_ENGINES = new Set(['gemini', 'gemini-omni', 'comfyui', 'comfyui-i2v', 'local']);
const ALLOWED_LLM_PROVIDERS = new Set(['gemini', 'openai', 'openrouter', 'lmstudio', 'ollama']);
const MODEL_RE = /^[a-zA-Z0-9._:/-]{1,100}$/;

interface AssistPromptBody {
    mode?: unknown;
    actionId?: unknown;
    label?: unknown;
    idea?: unknown;
    currentPrompt?: unknown;
    targetEngine?: unknown;
    durationSec?: unknown;
    characterName?: unknown;
    startLabel?: unknown;
    endLabel?: unknown;
    llmProvider?: unknown;
    llmModel?: unknown;
    llmBaseUrl?: unknown;
}

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, message: 'ログインしてください。' });
    }

    const body = await readBody<AssistPromptBody>(event);
    const mode = typeof body?.mode === 'string' && body.mode.trim() ? body.mode.trim() : 'motion';
    const actionId = typeof body?.actionId === 'string' ? body.actionId.trim() : '';
    const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 80) : '';
    const idea = typeof body?.idea === 'string' ? body.idea.trim().slice(0, 2000) : '';
    const currentPrompt = typeof body?.currentPrompt === 'string' ? body.currentPrompt.trim().slice(0, 8000) : '';
    const targetEngine = typeof body?.targetEngine === 'string' && body.targetEngine.trim()
        ? body.targetEngine.trim()
        : 'comfyui';
    const characterName = typeof body?.characterName === 'string' ? body.characterName.trim().slice(0, 80) : '';
    const startLabel = typeof body?.startLabel === 'string' ? body.startLabel.trim().slice(0, 80) : '';
    const endLabel = typeof body?.endLabel === 'string' ? body.endLabel.trim().slice(0, 80) : '';
    const llmProvider = typeof body?.llmProvider === 'string' && body.llmProvider.trim()
        ? body.llmProvider.trim().toLowerCase()
        : 'gemini';
    const llmModel = typeof body?.llmModel === 'string' ? body.llmModel.trim() : '';
    const llmBaseUrl = typeof body?.llmBaseUrl === 'string' ? body.llmBaseUrl.trim().slice(0, 200) : '';

    if (!ALLOWED_MODES.has(mode)) {
        throw createError({ statusCode: 400, message: 'プロンプト種別が不正です。' });
    }
    if (!isValidSlotId(actionId)) {
        throw createError({ statusCode: 400, message: 'アクション ID が無効です。' });
    }
    if (!ALLOWED_ENGINES.has(targetEngine)) {
        throw createError({ statusCode: 400, message: '生成方式の指定が不正です。' });
    }
    if (!ALLOWED_LLM_PROVIDERS.has(llmProvider)) {
        throw createError({ statusCode: 400, message: '未対応の相談先 LLM プロバイダです。' });
    }
    if (llmModel && !MODEL_RE.test(llmModel)) {
        throw createError({ statusCode: 400, message: 'モデル名指定が不正です。' });
    }

    const cliArgs = [
        'assist-prompt',
        '--mode',
        mode,
        '--action',
        actionId,
        '--target-engine',
        targetEngine,
        '--llm-provider',
        llmProvider,
    ];
    if (label) cliArgs.push('--label', label);
    if (idea) cliArgs.push('--idea', idea);
    if (currentPrompt) cliArgs.push('--current-prompt', currentPrompt);
    if (characterName) cliArgs.push('--character-name', characterName);
    if (startLabel) cliArgs.push('--start-label', startLabel);
    if (endLabel) cliArgs.push('--end-label', endLabel);
    if (llmModel) cliArgs.push('--llm-model', llmModel);
    if (llmBaseUrl && (llmProvider === 'lmstudio' || llmProvider === 'ollama')) {
        cliArgs.push('--llm-base-url', llmBaseUrl);
    }
    if (body?.durationSec !== undefined && body?.durationSec !== null && String(body.durationSec).trim() !== '') {
        const dur = Math.max(2, Math.min(15, Math.round(Number(body.durationSec))));
        if (Number.isFinite(dur)) cliArgs.push('--duration', String(dur));
    }
    const envFile = resolveDefaultEnvFile();
    if (envFile) {
        cliArgs.push('--env-file', envFile);
    }

    return runSlotStudioCli(cliArgs, 120_000);
});
