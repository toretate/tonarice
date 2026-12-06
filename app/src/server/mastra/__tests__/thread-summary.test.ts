import { expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageModel } from 'ai';
import { createMemoryIdentity, createMemoryStore } from '../memory-store';
import { appendMemoryTurn, deleteMemoryMessage, memoryMessageId } from '../memory-history';
import { getChatDatabase, readChatSequence, saveChatSummary } from '../chat-sequence';
import { estimateContextBytes, prepareThreadContext, resolveContextBudget } from '../thread-summary';

test('prepareThreadContext_保存順と増分要約を保持し削除後の旧世代の確定を拒否する', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-summary-'));
    let store = createMemoryStore(directory);
    const scope = { userId: 'owner', mascotId: 'mascot', sessionId: 'session', isSecret: false };
    const { thread: threadId } = createMemoryIdentity('owner', 'mascot', 'session', false);
    try {
        const turns = [
            { userId: 300, assistantId: 301, message: '条件は青色です。', reply: '了解' },
            { userId: 100, assistantId: 101, message: '訂正して緑色にします。', reply: '了解' }
        ];
        for (const turn of turns) await appendMemoryTurn(store.memory, scope, turn);
        const db = (await getChatDatabase(store.memory))!;
        const sequence = await readChatSequence(db, threadId);
        expect(sequence.sequence.map(message => message.id)).toEqual(
            [300, 301, 100, 101].map(id => memoryMessageId(scope, id))
        );
        const summarize = vi.fn(async (_previous, _span, _signal) => '現在の条件は緑色です。[TIMER:30,確認][happy]');
        const result = await prepareThreadContext({
            db, threadId, state: sequence.state,
            messages: sequence.sequence.map((row, index) => ({
                ...row, sender: index % 2 ? 'mascot' : 'user',
                text: index < 3 ? (index === 0 ? turns[0]!.message : turns[1]!.message) : '詳細。'.repeat(180)
            })),
            engine: 'lmstudio', model: {} as LanguageModel, message: '現在の条件は？', systemPrompt: '',
            maxOutputTokens: 4350, signal: new AbortController().signal, summarize
        });
        expect(summarize.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([expect.objectContaining({ text: turns[1]!.message })]));
        expect(result.summary).toBe('現在の条件は緑色です。');
        await store.storage.close();
        store = createMemoryStore(directory);
        const reopenedDb = (await getChatDatabase(store.memory))!;
        const prior = (await readChatSequence(reopenedDb, threadId)).state;
        expect(prior.summary).toBe(result.summary);
        await deleteMemoryMessage(store.memory, scope, memoryMessageId(scope, 100));
        expect((await readChatSequence(reopenedDb, threadId)).state.summary).toBe('');
        expect(await saveChatSummary(reopenedDb, threadId, prior, prior.coveredSeq + 1, '消えた情報')).toBe(false);
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('prepareThreadContext_圧縮が失敗しても直近の原文を予算内で返し別の要約処理を呼ばない', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-summary-failure-'));
    const store = createMemoryStore(directory);
    try {
        const db = (await getChatDatabase(store.memory))!;
        const summarize = vi.fn().mockRejectedValue(new Error('圧縮失敗'));
        const messages = [
            { id: 'old', seq: 1, sender: 'user', text: '長い発言。'.repeat(700) },
            { id: 'new', seq: 2, sender: 'user', text: '直近の制約' }
        ];
        const result = await prepareThreadContext({
            db, threadId: 'mock-thread', state: { generation: 0, coveredSeq: 0, summary: '' }, messages,
            engine: 'lmstudio', model: {} as LanguageModel, message: '確認', systemPrompt: '',
            signal: new AbortController().signal, summarize
        });
        expect(summarize).toHaveBeenCalledOnce();
        expect(result).toEqual({ summary: '', history: [messages[1]] });
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('prepareThreadContext_要約出力および既存の要約に混入した思考ブロックを除去する', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-summary-thought-'));
    const store = createMemoryStore(directory);
    try {
        const db = (await getChatDatabase(store.memory))!;
        const summarize = vi.fn(async () => '<|channel>thought\n新しい要約を作成\n<channel|>緑色の制約で確定。[happy]');
        const messages = [
            { id: 'm1', seq: 1, sender: 'user', text: '条件は緑です。' },
            { id: 'm2', seq: 2, sender: 'mascot', text: '了解。'.repeat(200) },
            { id: 'm3', seq: 3, sender: 'user', text: '直近の確認' }
        ];
        const polluted = await prepareThreadContext({
            db, threadId: 'thought-thread',
            state: { generation: 0, coveredSeq: 0, summary: '<|channel>thought\n古い思考\n<channel|>既存の要約です。' },
            messages, engine: 'lmstudio', model: {} as LanguageModel, message: '確認', systemPrompt: '',
            maxOutputTokens: 4350, signal: new AbortController().signal, summarize
        });
        expect(polluted.summary).toBe('緑色の制約で確定。');
        expect(polluted.summary).not.toContain('<|channel>');

        const cleanedExisting = await prepareThreadContext({
            db, threadId: 'thought-thread-existing',
            state: { generation: 0, coveredSeq: 3, summary: '<|channel>thought\n過去の思考\n<channel|>保存済みの綺麗な要約。' },
            messages, engine: 'lmstudio', model: {} as LanguageModel, message: '確認', systemPrompt: '',
            signal: new AbortController().signal, maySummarize: false
        });
        expect(cleanedExisting.summary).toBe('保存済みの綺麗な要約。');
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('prepareThreadContext_maxOutputTokensが8192かつ長いsystemPromptでも直近の対話履歴を保持する', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-summary-budget-'));
    const store = createMemoryStore(directory);
    try {
        const db = (await getChatDatabase(store.memory))!;
        const longSystemPrompt = 'あなたは対話型マスコットです。\n'.repeat(120);
        const messages = [
            { id: 'u1', seq: 1, sender: 'user', text: 'いや、さっきのストーリの続きを' },
            {
                id: 'a1',
                seq: 2,
                sender: 'mascot',
                text: 'どの展開にしますか？\n1. 出会い系\n2. 試練: 深い霧や暗い森へ進む\n3. 発見'
            }
        ];
        const result = await prepareThreadContext({
            db,
            threadId: 'budget-thread',
            state: { generation: 0, coveredSeq: 0, summary: '' },
            messages,
            engine: 'lmstudio',
            model: {} as LanguageModel,
            message: 'シレン',
            systemPrompt: longSystemPrompt,
            maxOutputTokens: 8192,
            signal: new AbortController().signal,
            maySummarize: false
        });
        expect(result.history.length).toBeGreaterThanOrEqual(2);
        expect(result.history.at(-1)?.text).toContain('試練');
        expect(result.history.at(-2)?.text).toContain('ストーリの続き');
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('prepareThreadContext_直前の長文応答が予算を超えてもUTF8境界を保って末尾を履歴に残す', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-summary-tail-'));
    const store = createMemoryStore(directory);
    try {
        const db = (await getChatDatabase(store.memory))!;
        const longStory = 'ピコの冒険はつづきます。'.repeat(160) + 'ここからが後半の物語の核心です！';
        const messages = [
            { id: 'u1', seq: 1, sender: 'user', text: 'ストーリーを作って' },
            { id: 'a1', seq: 2, sender: 'mascot', text: longStory }
        ];
        const summarize = vi.fn(async () => 'これまでのあらすじ');
        const result = await prepareThreadContext({
            db,
            threadId: 'tail-thread',
            state: { generation: 0, coveredSeq: 0, summary: '' },
            messages,
            engine: 'lmstudio',
            model: {} as LanguageModel,
            message: '続けて',
            systemPrompt: '親しみやすく返答',
            maxOutputTokens: 8192,
            signal: new AbortController().signal,
            summarize
        });
        expect(result.history.length).toBeGreaterThan(0);
        const last = result.history.at(-1);
        expect(last?.sender).toBe('mascot');
        expect(last?.text).toContain('ここからが後半の物語の核心です！');
        expect(last?.text).not.toContain('\uFFFD');
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('prepareThreadContext_大きな入力と添付とmaxOutputTokens8192でもモデル上限を超過させない', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-summary-cap-'));
    const store = createMemoryStore(directory);
    try {
        const db = (await getChatDatabase(store.memory))!;
        const systemPrompt = 'システム指示。'.repeat(180);
        const message = '今回の長い入力。'.repeat(180);
        const attachments = [
            { type: 'image' as const, name: 'a.png', url: 'data:image/png;base64,AA==' },
            { type: 'image' as const, name: 'b.png', url: 'data:image/png;base64,BB==' }
        ];
        const companionContext = '近況情報。'.repeat(40);
        const budgetPlan = resolveContextBudget({
            engine: 'lmstudio',
            systemPrompt,
            message,
            attachments,
            companionContext,
            maxOutputTokens: 8192
        });
        expect(budgetPlan.budget).toBe(0);
        expect(budgetPlan.inputCost).toBeGreaterThan(budgetPlan.total);
        expect(budgetPlan.maxOutputTokens).toBe(0);

        for (const remaining of [0, 1, 127, 128]) {
            const base = resolveContextBudget({
                engine: 'lmstudio',
                systemPrompt: 'S'.repeat(6000),
                message: 'x',
                maxOutputTokens: 2048
            });
            const boundaryLen = base.total - (base.inputCost - 1) - remaining;
            const plan = resolveContextBudget({
                engine: 'lmstudio',
                systemPrompt: 'S'.repeat(6000),
                message: 'A'.repeat(boundaryLen),
                maxOutputTokens: 2048
            });
            expect(plan.total - plan.inputCost).toBe(remaining);
            if (remaining === 0) {
                expect(plan.maxOutputTokens).toBe(0);
                expect(plan.budget).toBe(0);
            } else {
                expect(plan.maxOutputTokens).toBeLessThanOrEqual(remaining);
                expect(plan.inputCost + plan.maxOutputTokens + plan.budget).toBeLessThanOrEqual(plan.total);
            }
        }

        const result = await prepareThreadContext({
            db,
            threadId: 'cap-exceeded',
            state: { generation: 0, coveredSeq: 0, coveredOffset: 0, summary: '既存の要約' },
            messages: [
                { id: 'm1', seq: 1, sender: 'user', text: '過去の発言' },
                { id: 'm2', seq: 2, sender: 'mascot', text: '過去の応答' }
            ],
            engine: 'lmstudio',
            model: {} as LanguageModel,
            message,
            systemPrompt,
            attachments,
            companionContext,
            maxOutputTokens: 8192,
            signal: new AbortController().signal,
            maySummarize: false
        });
        expect(result).toEqual({ summary: '', history: [] });

        const tightSystem = '短めの指示。'.repeat(120);
        const tightPlan = resolveContextBudget({
            engine: 'lmstudio',
            systemPrompt: tightSystem,
            message: '質問です',
            attachments: [{ type: 'image', name: 'img.png', url: 'data:image/png;base64,AA==' }],
            maxOutputTokens: 8192
        });
        const tightResult = await prepareThreadContext({
            db,
            threadId: 'cap-fit',
            state: { generation: 0, coveredSeq: 0, coveredOffset: 0, summary: '' },
            messages: [
                { id: 'u1', seq: 1, sender: 'user', text: '前の話題。'.repeat(400) },
                { id: 'a1', seq: 2, sender: 'mascot', text: '長い返答。'.repeat(400) }
            ],
            engine: 'lmstudio',
            model: {} as LanguageModel,
            message: '質問です',
            systemPrompt: tightSystem,
            attachments: [{ type: 'image', name: 'img.png', url: 'data:image/png;base64,AA==' }],
            maxOutputTokens: 8192,
            signal: new AbortController().signal,
            maySummarize: false
        });
        const historyCost = tightResult.history.reduce((sum, item) => sum + estimateContextBytes(item.text ?? ''), 0);
        expect(tightPlan.inputCost + tightPlan.maxOutputTokens + historyCost).toBeLessThanOrEqual(tightPlan.total);
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('prepareThreadContext_1件で上限を超える長文を分割要約して後半の訂正を保持し発言者別にタグを扱う', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-summary-chunk-'));
    const store = createMemoryStore(directory);
    const scope = { userId: 'owner', mascotId: 'mascot', sessionId: 'chunked', isSecret: false };
    const { thread: threadId } = createMemoryIdentity('owner', 'mascot', 'chunked', false);
    try {
        const longUserMessage = '最初は青色でした。'
            + '<think>このユーザー例示タグは保持</think>'
            + '中間の詳しい経緯。'.repeat(320)
            + '最後に訂正して赤色にします。';
        await appendMemoryTurn(store.memory, scope, {
            userId: 100,
            assistantId: 101,
            message: longUserMessage,
            reply: '<|channel>thought\n内部思考\n<channel|>赤色で承知しました。[happy]'
        });
        const db = (await getChatDatabase(store.memory))!;
        const sequence = await readChatSequence(db, threadId);
        const summarize = vi.fn(async (previous: string, span: { sender?: string; text: string }[]) => {
            const combined = span.map(item => item.text).join('\n');
            if (combined.includes('最後に訂正して赤色にします')) {
                return '制約は赤色に変更済み。';
            }
            return previous ? `${previous} / 前半確認` : '前半は青色。';
        });

        // 後半が直近予算に収まる段階では部分進捗のみ記録し、後半の訂正をそのまま履歴に残す。
        const partial = await prepareThreadContext({
            db,
            threadId,
            state: sequence.state,
            messages: [
                { id: sequence.sequence[0]!.id, seq: sequence.sequence[0]!.seq, sender: 'user', text: longUserMessage },
                { id: sequence.sequence[1]!.id, seq: sequence.sequence[1]!.seq, sender: 'mascot', text: '了解です' }
            ],
            engine: 'lmstudio',
            model: {} as LanguageModel,
            message: '色はどちらですか？',
            systemPrompt: '',
            maxOutputTokens: 1024,
            signal: new AbortController().signal,
            summarize
        });
        expect(partial.history.map(item => item.text).join('\n')).toContain('最後に訂正して赤色にします');
        const midState = (await readChatSequence(db, threadId)).state;
        expect(midState.coveredSeq).toBe(0);
        expect(midState.coveredOffset).toBeGreaterThan(0);

        // 直近の発言が増えて長文全体が過去側へ押し出されると、残りチャンクまで要約して完了位置を進める。
        const completed = await prepareThreadContext({
            db,
            threadId,
            state: midState,
            messages: [
                { id: sequence.sequence[0]!.id, seq: sequence.sequence[0]!.seq, sender: 'user', text: longUserMessage },
                { id: sequence.sequence[1]!.id, seq: sequence.sequence[1]!.seq, sender: 'mascot', text: '了解。'.repeat(500) }
            ],
            engine: 'lmstudio',
            model: {} as LanguageModel,
            message: '色はどちらですか？',
            systemPrompt: '',
            maxOutputTokens: 1024,
            signal: new AbortController().signal,
            summarize
        });
        expect(completed.summary).toBe('制約は赤色に変更済み。');
        const saved = (await readChatSequence(db, threadId)).state;
        expect(saved.coveredSeq).toBe(sequence.sequence[0]!.seq);
        expect(saved.coveredOffset).toBe(0);

        // 既定の generateText 要約経路で、user のタグ例は残しつつ mascot 側の思考ブロックだけ除去することを確認する。
        const capturedPrompts: string[] = [];
        const mockLanguageModel = {
            specificationVersion: 'v2',
            provider: 'mock',
            modelId: 'mock-summary',
            supportedUrls: {},
            doGenerate: vi.fn(async (options: { prompt?: unknown }) => {
                capturedPrompts.push(JSON.stringify(options.prompt));
                return {
                    content: [{ type: 'text', text: '例示保持要約' }],
                    finishReason: 'stop',
                    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
                    warnings: []
                };
            })
        } as unknown as LanguageModel;
        await prepareThreadContext({
            db,
            threadId: 'speaker-aware-thread',
            state: { generation: 0, coveredSeq: 0, coveredOffset: 0, summary: '' },
            messages: [
                { id: 'u1', seq: 1, sender: 'user', text: 'タグ例 <think>ユーザー入力</think> [happy]' },
                { id: 'a1', seq: 2, sender: 'mascot', text: '<|channel>thought\n削除対象\n<channel|>了解[happy]' },
                { id: 'u2', seq: 3, sender: 'user', text: '長めの確認。'.repeat(600) }
            ],
            engine: 'lmstudio',
            model: mockLanguageModel,
            message: '続けて',
            systemPrompt: '',
            maxOutputTokens: 256,
            signal: new AbortController().signal
        });
        expect(capturedPrompts).toHaveLength(1);
        expect(capturedPrompts[0]).toContain('<think>ユーザー入力</think>');
        expect(capturedPrompts[0]).not.toContain('削除対象');

        // コードフェンスがチャンク境界を跨ぐ長文のassistant応答でも後続チャンク内の</think>例示が保護されること。
        const fenceCrossingAssistant = '先頭の説明です。\n```xml\n'
            + '<note>説明テキスト</note>\n'.repeat(170)
            + '重要タグ例: </think>\n末尾の制約も必ず保持する\n```\n最後の結論';
        const chunkedSpans: string[] = [];
        await prepareThreadContext({
            db,
            threadId: 'fence-chunk-thread',
            state: { generation: 0, coveredSeq: 0, coveredOffset: 0, summary: '' },
            messages: [
                { id: 'a-fence', seq: 1, sender: 'mascot', text: fenceCrossingAssistant },
                { id: 'u-recent', seq: 2, sender: 'user', text: '了解。'.repeat(500) }
            ],
            engine: 'lmstudio',
            model: {} as LanguageModel,
            message: '要約確認',
            systemPrompt: '',
            maxOutputTokens: 1024,
            signal: new AbortController().signal,
            summarize: async (_prev, span) => {
                chunkedSpans.push(span.map(item => item.text).join('\n'));
                return 'コード例付き要約';
            }
        });
        expect(chunkedSpans.length).toBeGreaterThanOrEqual(2);
        const joinedChunks = chunkedSpans.join('');
        expect(joinedChunks).toContain('重要タグ例: </think>');
        expect(joinedChunks).toContain('末尾の制約も必ず保持する');
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});
