import { expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageModel } from 'ai';
import { createMemoryIdentity, createMemoryStore } from '../memory-store';
import { appendMemoryTurn, deleteMemoryMessage, memoryMessageId } from '../memory-history';
import { getChatDatabase, readChatSequence, saveChatSummary } from '../chat-sequence';
import { prepareThreadContext } from '../thread-summary';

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
