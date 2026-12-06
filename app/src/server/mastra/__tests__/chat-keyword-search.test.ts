import { expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryIdentity, createMemoryStore } from '../memory-store';
import { appendMemoryTurn, deleteMemoryMessage, memoryMessageId } from '../memory-history';
import { executeChatSql, getChatDatabase, type ChatDatabase } from '../chat-sequence';
import { keywordTerms, searchConversationKeywords, searchSharedKeywords } from '../chat-keyword-search';
import { searchMemosFromDb } from '../../utils/memos-service';
import { searchTasksFromDb } from '../../utils/tasks-service';
import { mastraKeywordSearchTool } from '../chat-keyword-tool';

vi.mock('../../utils/memos-service', () => ({ searchMemosFromDb: vi.fn() }));
vi.mock('../../utils/tasks-service', () => ({ searchTasksFromDb: vi.fn() }));
vi.mock('../../utils/mascot-prompts', () => ({ isOwnedMascot: vi.fn().mockReturnValue(true) }));

test('searchConversationKeywords_日本語の短語と自然文を検索し会話の所属と削除を照合する', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-keywords-'));
    const store = createMemoryStore(directory);
    const scope = { userId: 'owner', mascotId: 'mascot', sessionId: 'past', isSecret: false };
    const { thread: currentThread } = createMemoryIdentity('owner', 'mascot', 'current', false);
    const turn = { userId: 100, assistantId: 101, message: '睡眠と締切を相談した。定例会議で合意。', reply: '確認した' };
    try {
        for (const target of [
            scope, { ...scope, sessionId: 'current' }, { ...scope, userId: 'other' },
            { ...scope, mascotId: 'other' }, { ...scope, isSecret: true }
        ]) await appendMemoryTurn(store.memory, target, turn);
        const db = (await getChatDatabase(store.memory))!;
        for (const query of ['睡眠', '睡眠 締切', '前回の定例会議について教えて']) {
            const hits = await searchConversationKeywords(db, 'owner', 'mascot', currentThread, keywordTerms(query));
            expect(hits).toEqual([expect.objectContaining({ sessionId: 'past', text: turn.message })]);
        }
        const id = memoryMessageId(scope, 100);
        await db.execute('DROP TRIGGER tonarice_keyword_delete_source');
        await deleteMemoryMessage(store.memory, scope, id);
        expect(await searchConversationKeywords(db, 'owner', 'mascot', currentThread, keywordTerms('睡眠 締切'))).toEqual([]);
        await appendMemoryTurn(store.memory, scope, { userId: 55, assistantId: 56, message: '定例会議の修正', reply: '確認した' });
        const later = await searchConversationKeywords(db, 'owner', 'mascot', currentThread, keywordTerms('定例会議'));
        expect(later).toEqual([expect.objectContaining({ text: '定例会議の修正' })]);
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('searchConversationKeywords_旧版索引をバージョン更新で再構築し思考専用語をヒットさせない', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-keywords-v2-'));
    const store = createMemoryStore(directory);
    const pastScope = { userId: 'owner', mascotId: 'mascot', sessionId: 'past-legacy', isSecret: false };
    const { resource, thread: pastThread } = createMemoryIdentity('owner', 'mascot', 'past-legacy', false);
    const { thread: currentThread } = createMemoryIdentity('owner', 'mascot', 'current', false);
    try {
        await appendMemoryTurn(store.memory, pastScope, {
            userId: 100,
            assistantId: 101,
            message: '旅行の相談をしよう',
            reply: '<|channel>thought\n思考専用語を含む内部メモ\n<channel|>京都の旅館候補を確認しましょう。'
        });
        for (let index = 0; index < 10; index++) {
            await appendMemoryTurn(store.memory, { ...pastScope, sessionId: `noise-${index}` }, {
                userId: 200 + index * 2,
                assistantId: 201 + index * 2,
                message: '別の雑談',
                reply: '<|channel>thought\n思考専用語と旅行の内部思考\n<channel|>本文には一致なし。'
            });
        }
        const db = (await getChatDatabase(store.memory))!;
        const seqResult = await db.execute('SELECT seq, message_id, thread_id FROM tonarice_chat_sequence ORDER BY seq');
        // version 列のない旧版チェックポイント・汚染済み索引を手動で再現する。
        await executeChatSql(db, `
            CREATE TABLE tonarice_keyword_checkpoint (
                resource_id TEXT PRIMARY KEY,
                seq INTEGER NOT NULL
            );
            CREATE TABLE tonarice_keyword_document (
                seq INTEGER PRIMARY KEY,
                message_id TEXT UNIQUE NOT NULL,
                resource_id TEXT NOT NULL,
                thread_id TEXT NOT NULL,
                normalized TEXT NOT NULL
            );
            CREATE VIRTUAL TABLE tonarice_keyword_fts USING fts5(normalized, tokenize = 'trigram');
            CREATE TRIGGER tonarice_keyword_document_insert AFTER INSERT ON tonarice_keyword_document
            BEGIN
                INSERT INTO tonarice_keyword_fts (rowid, normalized) VALUES (NEW.seq, NEW.normalized);
            END;
            CREATE TRIGGER tonarice_keyword_document_delete AFTER DELETE ON tonarice_keyword_document
            BEGIN
                DELETE FROM tonarice_keyword_fts WHERE rowid = OLD.seq;
            END;
        `);
        let maxSeq = 0;
        for (const row of seqResult.rows) {
            const seq = Number(row.seq);
            maxSeq = Math.max(maxSeq, seq);
            await db.execute({
                sql: 'INSERT INTO tonarice_keyword_document (seq, message_id, resource_id, thread_id, normalized) VALUES (?, ?, ?, ?, ?)',
                args: [seq, String(row.message_id), resource, String(row.thread_id), '思考専用語 旅行 旅館候補']
            });
        }
        await db.execute({
            sql: 'INSERT INTO tonarice_keyword_checkpoint (resource_id, seq) VALUES (?, ?)',
            args: [resource, maxSeq]
        });

        expect(await searchConversationKeywords(db, 'owner', 'mascot', currentThread, keywordTerms('思考専用語'))).toEqual([]);
        const validHits = await searchConversationKeywords(db, 'owner', 'mascot', currentThread, keywordTerms('京都の旅館候補'));
        expect(validHits).toEqual([
            expect.objectContaining({
                sessionId: 'past-legacy',
                text: '京都の旅館候補を確認しましょう。'
            })
        ]);
        const checkpoint = await db.execute({
            sql: 'SELECT version FROM tonarice_keyword_checkpoint WHERE resource_id = ?',
            args: [resource]
        });
        expect(Number(checkpoint.rows[0]?.version)).toBe(2);

        // サニタイズ済みメタデータを持つ応答は閉じタグ例を保持したまま検索結果にも残ること。
        await appendMemoryTurn(store.memory, { ...pastScope, sessionId: 'sanitized-preserved-search' }, {
            userId: 300,
            assistantId: 301,
            message: 'タグ確認',
            reply: '京都の説明</think>は検索でも保持される',
            sanitized: true
        });
        const preservedSearch = await searchConversationKeywords(db, 'owner', 'mascot', currentThread, keywordTerms('京都の説明'));
        expect(preservedSearch).toEqual(expect.arrayContaining([
            expect.objectContaining({
                sessionId: 'sanitized-preserved-search',
                text: '京都の説明</think>は検索でも保持される'
            })
        ]));
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('searchSharedKeywords_とsearchPastRecords_長文メモとタスクを600文字以内に抜粋しツール全体サイズを制限する', async () => {
    const longBody = '冒頭の一般メモ。'.repeat(200) + '末尾の重要決定事項：来週水曜日に進捗確認を実施。';
    const hugeMemos = Array.from({ length: 8 }, (_, index) => ({
        id: `memo-${index}`,
        content: `先頭共通メモ${index}：` + '共通計画の背景情報。'.repeat(90)
    }));
    vi.mocked(searchMemosFromDb).mockReturnValue([
        { id: 'memo-long', content: longBody },
        ...hugeMemos
    ] as ReturnType<typeof searchMemosFromDb>);
    vi.mocked(searchTasksFromDb).mockReturnValue([
        { id: 'task-long', title: '重要タスク', description: '作業ログ。'.repeat(200) + '最終確認完了条件。' }
    ]);

    const sharedHits = searchSharedKeywords('owner', keywordTerms('重要決定事項'));
    expect(sharedHits[0]?.id).toBe('memo-long');
    expect(sharedHits[0]?.text.length).toBeLessThanOrEqual(600);
    expect(sharedHits[0]?.text).toContain('重要決定事項');

    const execute = mastraKeywordSearchTool.execute!;
    const directory = mkdtempSync(join(tmpdir(), 'tonarice-tool-limit-'));
    const store = createMemoryStore(directory);
    try {
        const db = (await getChatDatabase(store.memory))!;
        const options = {
            requestContext: new Map([['keywordSearchScope', {
                db, owner: 'owner', mascot: 'mascot', currentThread: 'current'
            }]])
        } as unknown as Parameters<typeof execute>[1];
        const response = await execute({ query: '共通計画' }, options) as { results: { text: string }[] };
        const totalChars = response.results.reduce((sum, item) => sum + item.text.length, 0);
        expect(response.results.length).toBeGreaterThan(0);
        expect(totalChars).toBeLessThanOrEqual(3600);
    } finally {
        await store.storage.close();
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* OS の一時領域に残す。 */ }
    }
});

test('searchSharedKeywords_ユーザー共有のメモとタスクの出典を区別する', () => {
    vi.mocked(searchMemosFromDb).mockReturnValue([{ id: 'memo-1', content: '今週は睡眠を取る' }] as ReturnType<typeof searchMemosFromDb>);
    vi.mocked(searchTasksFromDb).mockReturnValue([{ id: 'task-1', title: '締切を確認する' }]);
    const hits = searchSharedKeywords('owner', keywordTerms('睡眠 締切'));
    expect(hits.map(({ kind, id }) => ({ kind, id }))).toEqual([
        { kind: 'memo', id: 'memo-1' }, { kind: 'task', id: 'task-1' }
    ]);
    expect(searchMemosFromDb).toHaveBeenCalledWith('owner');
    expect(searchTasksFromDb).toHaveBeenCalledWith('owner');
});

test('searchPastRecords_索引に接続できなくてもツール失敗を応答に変換する', async () => {
    const execute = mastraKeywordSearchTool.execute!;
    const options = {
        requestContext: new Map([['keywordSearchScope', {
            db: { transaction: () => Promise.reject(new Error('unavailable')) } as unknown as ChatDatabase,
            owner: 'owner', mascot: 'mascot', currentThread: 'current'
        }]])
    } as unknown as Parameters<typeof execute>[1];
    await expect(execute({ query: '睡眠' }, options)).resolves.toMatchObject({ results: [], unavailable: true });
});
