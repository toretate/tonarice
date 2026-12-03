import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { MastraChatService } from '../mastra-chat-service';
import { resetMastraRuntimeForTest } from '../runtime';
import { GenerationBudget } from '../generation-budget';
import { isContextLimitError } from '../../utils/context-limit-error';
import { resolveContextBudget } from '../thread-summary';

describe('MastraChatService.generateResponseのテスト', () => {
    it('generateResponse_中断後にAgentが空で終了しても代替文を正常応答として返さないこと', async () => {
        const controller = new AbortController();
        const budget = new GenerationBudget(controller.signal);
        const model = createMockModel({ mockText: '未使用', version: 'v2' });
        let finish!: () => void;
        vi.spyOn(model as any, 'doGenerate').mockImplementation(async () => {
            await new Promise<void>(resolve => { finish = resolve; });
            return { content: [], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 0 }, warnings: [] };
        });
        const pending = MastraChatService.generateResponse({
            message: '試験', systemPrompt: '', engine: 'lmstudio', modelId: 'test', resolvedModel: model, generationBudget: budget
        });
        const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        await vi.waitFor(() => expect(finish).toBeDefined());
        controller.abort();
        finish();
        await rejected;
        budget.dispose();
    });
    beforeEach(() => {
        resetMastraRuntimeForTest();
    });

    afterEach(() => {
        resetMastraRuntimeForTest();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('generateResponse_連続するリクエストで指定された異なるモデルを使用すること', async () => {
        const firstModel = createMockModel({
            mockText: '最初のモデルの応答',
            version: 'v2'
        });
        const secondModel = createMockModel({
            mockText: '次のモデルの応答',
            version: 'v2'
        });

        const first = await MastraChatService.generateResponse({
            message: 'こんにちは',
            systemPrompt: '簡潔に回答してください。',
            resolvedModel: firstModel,
            engine: 'gemini',
            modelId: 'first-model'
        });
        const second = await MastraChatService.generateResponse({
            message: 'こんにちは',
            systemPrompt: '簡潔に回答してください。',
            resolvedModel: secondModel,
            engine: 'openai',
            modelId: 'second-model'
        });

        expect(first).toBe('最初のモデルの応答');
        expect(second).toBe('次のモデルの応答');
    });

    it('generateResponse_履歴と添付画像をAgentへ渡すこと', async () => {
        const model = createMockModel({ mockText: '確認しました', version: 'v2' });
        const generate = vi.spyOn(model as { doGenerate: (options: unknown) => Promise<unknown> }, 'doGenerate');
        const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n9sAAAAASUVORK5CYII=';

        const reply = await MastraChatService.generateResponse({
            message: '画像を確認して',
            systemPrompt: '簡潔に回答してください。',
            resolvedModel: model,
            engine: 'openai',
            modelId: 'test-model',
            history: [
                { sender: 'user', text: '前の質問' },
                { sender: 'mascot', text: '前の返事' }
            ],
            attachments: [{ type: 'image', name: 'sample.png', url: `data:image/png;base64,${image}` }]
        });

        expect(reply).toBe('確認しました');
        expect(generate).toHaveBeenCalledOnce();
        const request = JSON.stringify(generate.mock.calls[0]?.[0]);
        expect(request).toContain('前の質問');
        expect(request).toContain('前の返事');
        expect(request).toContain('画像を確認して');
        expect(request).toContain('image/png');
    });

    it('generateResponse_設定が有効な発話だけ天気ツールを公開すること', async () => {
        const enabledCall = vi.fn();
        const disabledCall = vi.fn();
        const enabledModel = createMockModel({ mockText: '天気の応答', spyGenerate: enabledCall, version: 'v2' });
        const disabledModel = createMockModel({ mockText: '通常の応答', spyGenerate: disabledCall, version: 'v2' });

        await MastraChatService.generateResponse({
            message: '東京の天気は？', systemPrompt: '簡潔に回答してください。',
            resolvedModel: enabledModel, engine: 'gemini', modelId: 'enabled-model', weatherEnabled: true
        });
        await MastraChatService.generateResponse({
            message: '東京の天気は？', systemPrompt: '簡潔に回答してください。',
            resolvedModel: disabledModel, engine: 'gemini', modelId: 'disabled-model', weatherEnabled: false
        });

        expect(JSON.stringify(enabledCall.mock.calls[0]?.[0])).toContain('getWeather');
        expect(JSON.stringify(disabledCall.mock.calls[0]?.[0])).not.toContain('getWeather');
    });

    it('generateResponse_天気ツールを一度実行して結果を返答に反映すること', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                current: {
                    temperature_2m: 22.5,
                    relative_humidity_2m: 65,
                    weather_code: 3,
                    wind_speed_10m: 12
                }
            })
        });
        vi.stubGlobal('fetch', fetchMock);
        const model = createMockModel({ mockText: '使わない応答', version: 'v2' });
        const generate = vi.spyOn(model as { doGenerate: (options: unknown) => Promise<unknown> }, 'doGenerate');
        let callCount = 0;
        generate.mockImplementation(async () => {
            callCount += 1;
            return {
                content: callCount === 1
                    ? [
                        { type: 'tool-call', toolCallId: 'weather-1', toolName: 'getWeather', input: '{"city":"東京"}' },
                        { type: 'tool-call', toolCallId: 'weather-2', toolName: 'getWeather', input: '{"city":"東京"}' }
                    ]
                    : [{ type: 'text', text: '東京は曇りで22.5°Cです。' }],
                finishReason: callCount === 1 ? 'tool-calls' : 'stop',
                usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
                warnings: []
            };
        });

        const reply = await MastraChatService.generateResponse({
            message: '東京の天気は？', systemPrompt: '簡潔に回答してください。',
            resolvedModel: model, engine: 'gemini', modelId: 'test-model', weatherEnabled: true
        });

        expect(reply).toContain('曇り');
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(generate).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(generate.mock.calls[1]?.[0])).toContain('22.5°C');
        expect(JSON.stringify(generate.mock.calls[1]?.[0])).toContain('取得済み');
    });

    it('generateResponse_channel思考ブロックを除去して感情タグと本文だけを残すこと', async () => {
        const model = createMockModel({
            mockText: '<|channel>thought\nユーザーへの返答を考えよう。\n<channel|>おかえり！今日はどうだった？ [happy]',
            version: 'v2'
        });

        const reply = await MastraChatService.generateResponse({
            message: 'ただいま',
            systemPrompt: '親しみやすく返答',
            resolvedModel: model,
            engine: 'lmstudio',
            modelId: 'gemma-4'
        });

        expect(reply).toBe('おかえり！今日はどうだった？ [happy]');
    });

    it('generateResponse_複数ステップのツール実行でも各ステップの思考ブロックを除去すること', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                current: { temperature_2m: 18, relative_humidity_2m: 50, weather_code: 0, wind_speed_10m: 5 }
            })
        });
        vi.stubGlobal('fetch', fetchMock);
        const model = createMockModel({ mockText: '未使用', version: 'v2' });
        let callCount = 0;
        vi.spyOn(model as { doGenerate: (options: unknown) => Promise<unknown> }, 'doGenerate').mockImplementation(async () => {
            callCount += 1;
            if (callCount === 1) {
                return {
                    content: [
                        { type: 'text', text: 'テンプレート側で開始済みの思考\n<channel|>調べてみるね！' },
                        { type: 'tool-call', toolCallId: 'weather-step', toolName: 'getWeather', input: '{"city":"東京"}' }
                    ],
                    finishReason: 'tool-calls',
                    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
                    warnings: []
                };
            }
            return {
                content: [{ type: 'text', text: '<|channel>thought\n天気の結果を伝える\n<channel|>東京は快晴だよ！ [happy]' }],
                finishReason: 'stop',
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
                warnings: []
            };
        });

        const reply = await MastraChatService.generateResponse({
            message: '東京の天気は？',
            systemPrompt: '簡潔に回答してください。',
            resolvedModel: model,
            engine: 'lmstudio',
            modelId: 'gemma-4',
            weatherEnabled: true
        });

        expect(reply).toBe('調べてみるね！\n東京は快晴だよ！ [happy]');
        expect(reply).not.toContain('channel|>');
    });

    it('generateResponse_思考のみでlength打ち切りになった場合は長文打ち切りフォールバックを返すこと', async () => {
        const model = createMockModel({ mockText: '未使用', version: 'v2' });
        vi.spyOn(model as { doGenerate: (options: unknown) => Promise<unknown> }, 'doGenerate').mockResolvedValue({
            content: [{ type: 'text', text: '<|channel>thought\n思考の途中で上限に達した...' }],
            finishReason: 'length',
            usage: { inputTokens: 10, outputTokens: 2048, totalTokens: 2058 },
            warnings: []
        });

        const reply = await MastraChatService.generateResponse({
            message: '長い相談',
            systemPrompt: '簡潔に回答してください。',
            resolvedModel: model,
            engine: 'lmstudio',
            modelId: 'gemma-4'
        });

        expect(reply).toBe('うーん、考えているうちに言葉が長くなりすぎちゃったみたい…！ごめんね、もう一度お願いできる？（応答長の上限を上げると安定するよ）');
        expect(reply).not.toContain('thought');
    });

    it('generateResponse_ツール成功後に最終発話が思考のみで空ならツール結果のmessageを返すこと', async () => {
        const model = createMockModel({ mockText: '未使用', version: 'v2' });
        let callCount = 0;
        vi.spyOn(model as { doGenerate: (options: unknown) => Promise<unknown> }, 'doGenerate').mockImplementation(async () => {
            callCount += 1;
            if (callCount === 1) {
                return {
                    content: [{
                        type: 'tool-call',
                        toolCallId: 'task-1',
                        toolName: 'manageTasks',
                        input: '{"action":"add","title":"牛乳を買う"}'
                    }],
                    finishReason: 'tool-calls',
                    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
                    warnings: []
                };
            }
            return {
                content: [{ type: 'text', text: '<|channel>thought\nツール結果を確認したところで上限\n' }],
                finishReason: 'length',
                usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
                warnings: []
            };
        });

        const reply = await MastraChatService.generateResponse({
            message: '牛乳を買うタスクを追加して',
            systemPrompt: '簡潔に回答してください。',
            resolvedModel: model,
            engine: 'lmstudio',
            modelId: 'gemma-4',
            executeDataTool: async () => JSON.stringify({
                success: true,
                message: 'タスク「牛乳を買う」を追加しました。'
            })
        });

        expect(reply).toBe('タスク「牛乳を買う」を追加しました。');
        expect(reply).not.toContain('<|channel>');
    });

    it('generateResponse_構造化reasoningパートを除外しつつ本文中のcloseタグ例を保持すること', async () => {
        const model = createMockModel({ mockText: '未使用', version: 'v2' });
        vi.spyOn(model as { doGenerate: (options: unknown) => Promise<unknown> }, 'doGenerate').mockResolvedValue({
            content: [
                { type: 'reasoning', text: '内部の推論ステップです。' },
                { type: 'text', text: '解説: 終了タグの例として </think> を使うことがあります。' }
            ],
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            warnings: []
        });

        const reply = await MastraChatService.generateResponse({
            message: 'タグの例を教えて',
            systemPrompt: '親しみやすく返答',
            resolvedModel: model,
            engine: 'openai',
            modelId: 'gpt-4o-mini'
        });

        expect(reply).toBe('解説: 終了タグの例として </think> を使うことがあります。');
        expect(reply).not.toContain('内部の推論ステップ');
    });

    it('generateResponse_入力残量の境界値で出力枠をクランプし残量0以下なら生成前に拒否すること', async () => {
        const systemPrompt = 'S'.repeat(6000);
        const zeroModel = createMockModel({ mockText: '呼ばれない', version: 'v2' });
        const zeroSpy = vi.spyOn(zeroModel as { doGenerate: (options: unknown) => Promise<unknown> }, 'doGenerate');
        const zeroOverflowMessage = 'M'.repeat(650);
        let caught: unknown;
        try {
            await MastraChatService.generateResponse({
                message: zeroOverflowMessage,
                systemPrompt,
                resolvedModel: zeroModel,
                engine: 'lmstudio',
                modelId: 'gemma-4',
                maxOutputTokens: 2048
            });
        } catch (error) {
            caught = error;
        }
        expect(isContextLimitError(caught)).toBe(true);
        expect(zeroSpy).not.toHaveBeenCalled();

        for (const remainingTarget of [1, 127, 128]) {
            const basePlan = resolveContextBudget({
                engine: 'lmstudio',
                systemPrompt,
                message: 'x',
                maxOutputTokens: 2048
            });
            const fillBytes = basePlan.total - (basePlan.inputCost - 1) - remainingTarget;
            const fitMessage = 'A'.repeat(fillBytes);
            const expectedPlan = resolveContextBudget({
                engine: 'lmstudio',
                systemPrompt,
                message: fitMessage,
                maxOutputTokens: 2048
            });
            expect(expectedPlan.total - expectedPlan.inputCost).toBe(remainingTarget);
            expect(expectedPlan.inputCost + expectedPlan.maxOutputTokens + expectedPlan.budget).toBeLessThanOrEqual(expectedPlan.total);

            const fitModel = createMockModel({ mockText: '境界応答', version: 'v2' });
            const doGenerate = vi.spyOn(fitModel as { doGenerate: (options: { maxOutputTokens?: number }) => Promise<unknown> }, 'doGenerate');
            const reply = await MastraChatService.generateResponse({
                message: fitMessage,
                systemPrompt,
                resolvedModel: fitModel,
                engine: 'lmstudio',
                modelId: 'gemma-4',
                maxOutputTokens: 2048
            });
            expect(reply).toBe('境界応答');
            expect(doGenerate.mock.calls[0]?.[0]?.maxOutputTokens).toBe(remainingTarget);
        }
    });
});
