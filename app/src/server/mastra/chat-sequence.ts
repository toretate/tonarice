import { TABLE_MESSAGES, TABLE_THREADS } from '@mastra/core/storage';
import type { Memory } from '@mastra/memory';
import type { LibSQLStore, SqliteClient, SqliteTransaction, SqliteTransactionMode } from '@mastra/libsql';

export type ChatTransaction = SqliteTransaction & { executeMultiple?: (sql: string) => Promise<void> };
export type ChatDatabase = SqliteClient & {
    executeMultiple?: (sql: string) => Promise<void>;
    transaction(mode?: SqliteTransactionMode): Promise<ChatTransaction>;
};

const adapters = new WeakMap<Memory, { storage: LibSQLStore; client: ChatDatabase; initialized?: Promise<void> }>();

export function registerChatSequence(memory: Memory, storage: LibSQLStore) {
    const client = (storage as unknown as { client?: ChatDatabase }).client;
    if (!client) throw new Error('LibSQLStoreのデータベースクライアントを取得できません。');
    adapters.set(memory, { storage, client });
}

export async function withChatTransaction<T>(
    db: ChatDatabase,
    mode: 'write' | 'read',
    operation: (tx: ChatTransaction) => Promise<T>
): Promise<T> {
    const tx = await db.transaction(mode);
    try {
        const result = await operation(tx);
        await tx.commit();
        return result;
    } finally {
        tx.close();
    }
}

export async function executeChatSql(target: ChatDatabase | ChatTransaction, sql: string): Promise<void> {
    if (typeof target.executeMultiple === 'function') {
        await target.executeMultiple(sql);
        return;
    }
    await target.execute(sql);
}

export async function getChatDatabase(memory: Memory): Promise<ChatDatabase | undefined> {
    const adapter = adapters.get(memory);
    if (!adapter) return;
    adapter.initialized ??= initialize(adapter).catch(error => {
        adapter.initialized = undefined;
        throw error;
    });
    await adapter.initialized;
    return adapter.client;
}

async function initialize({ storage, client }: { storage: LibSQLStore; client: ChatDatabase }) {
    await storage.init();
    await withChatTransaction(client, 'write', async tx => {
        // 原文の保存・削除と同じ DB 接続とトランザクションで保存順と要約の世代を更新する。
        await executeChatSql(tx, `
            CREATE TABLE IF NOT EXISTS tonarice_chat_sequence (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT NOT NULL UNIQUE,
                thread_id TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS tonarice_chat_sequence_thread ON tonarice_chat_sequence(thread_id, seq);
            CREATE TABLE IF NOT EXISTS tonarice_chat_context (
                thread_id TEXT PRIMARY KEY,
                generation INTEGER NOT NULL DEFAULT 0,
                covered_seq INTEGER NOT NULL DEFAULT 0,
                covered_offset INTEGER NOT NULL DEFAULT 0,
                summary TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS tonarice_learning_jobs (
                source_id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                mascot_id TEXT NOT NULL,
                thread_id TEXT NOT NULL,
                source_seq INTEGER NOT NULL,
                observed_at INTEGER NOT NULL,
                due_at INTEGER NOT NULL,
                model_settings TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                attempts INTEGER NOT NULL DEFAULT 0,
                lease_token TEXT
            );
            CREATE INDEX IF NOT EXISTS tonarice_learning_due ON tonarice_learning_jobs(status, due_at);
            CREATE INDEX IF NOT EXISTS tonarice_learning_owner ON tonarice_learning_jobs(user_id, mascot_id, source_seq);
            CREATE TRIGGER IF NOT EXISTS tonarice_chat_insert AFTER INSERT ON "${TABLE_MESSAGES}"
            BEGIN
                INSERT INTO tonarice_chat_sequence (message_id, thread_id) VALUES (NEW.id, NEW.thread_id);
            END;
            CREATE TRIGGER IF NOT EXISTS tonarice_learning_insert AFTER INSERT ON tonarice_chat_sequence
            WHEN EXISTS (
                SELECT 1 FROM "${TABLE_MESSAGES}" m WHERE m.id = NEW.message_id AND m.role = 'user'
                AND CASE WHEN json_valid(m.content) THEN json_type(m.content, '$.metadata.learning') = 'object' ELSE 0 END
            )
            BEGIN
                INSERT INTO tonarice_learning_jobs
                    (source_id, user_id, mascot_id, thread_id, source_seq, observed_at, due_at, model_settings, status)
                SELECT NEW.message_id, json_extract(m.content, '$.metadata.learning.userId'),
                    json_extract(m.content, '$.metadata.learning.mascotId'), NEW.thread_id, NEW.seq,
                    json_extract(m.content, '$.metadata.learning.observedAt'),
                    json_extract(m.content, '$.metadata.learning.dueAt'),
                    json_extract(m.content, '$.metadata.learning.model'),
                    CASE WHEN json_extract(m.content, '$.metadata.learning.eligible') THEN 'pending' ELSE 'excluded' END
                FROM "${TABLE_MESSAGES}" m WHERE m.id = NEW.message_id;
                UPDATE tonarice_learning_jobs SET due_at = MAX(due_at,
                    (SELECT due_at FROM tonarice_learning_jobs WHERE source_id = NEW.message_id))
                WHERE thread_id = NEW.thread_id AND status IN ('pending', 'pending_credentials');
            END;
            CREATE TRIGGER IF NOT EXISTS tonarice_learning_delete AFTER DELETE ON "${TABLE_MESSAGES}"
            BEGIN
                DELETE FROM tonarice_learning_jobs WHERE source_id = OLD.id;
            END;
        `);
        const contextInfo = await tx.execute('PRAGMA table_info(tonarice_chat_context)');
        const contextColumns = new Set(contextInfo.rows.map(column => String(column.name)));
        if (!contextColumns.has('covered_offset')) {
            await tx.execute('ALTER TABLE tonarice_chat_context ADD COLUMN covered_offset INTEGER NOT NULL DEFAULT 0');
        }
        // 既存 DB のトリガーでも covered_offset をリセットできるよう再定義する。
        await executeChatSql(tx, `
            DROP TRIGGER IF EXISTS tonarice_chat_delete;
            DROP TRIGGER IF EXISTS tonarice_chat_update;
            DROP TRIGGER IF EXISTS tonarice_chat_thread_delete;
            CREATE TRIGGER tonarice_chat_delete AFTER DELETE ON "${TABLE_MESSAGES}"
            BEGIN
                DELETE FROM tonarice_chat_sequence WHERE message_id = OLD.id;
                INSERT INTO tonarice_chat_context (thread_id, generation) VALUES (OLD.thread_id, 1)
                ON CONFLICT(thread_id) DO UPDATE SET generation = generation + 1, covered_seq = 0, covered_offset = 0, summary = '';
            END;
            CREATE TRIGGER tonarice_chat_update AFTER UPDATE OF content ON "${TABLE_MESSAGES}"
            WHEN OLD.content IS NOT NEW.content
            BEGIN
                INSERT INTO tonarice_chat_context (thread_id, generation) VALUES (OLD.thread_id, 1)
                ON CONFLICT(thread_id) DO UPDATE SET generation = generation + 1, covered_seq = 0, covered_offset = 0, summary = '';
            END;
            CREATE TRIGGER tonarice_chat_thread_delete AFTER DELETE ON "${TABLE_THREADS}"
            BEGIN
                INSERT INTO tonarice_chat_context (thread_id, generation) VALUES (OLD.id, 1)
                ON CONFLICT(thread_id) DO UPDATE SET generation = generation + 1, covered_seq = 0, covered_offset = 0, summary = '';
            END;
        `);
        const info = await tx.execute('PRAGMA table_info(tonarice_learning_jobs)');
        const jobColumns = new Set(info.rows.map(column => String(column.name)));
        if (!jobColumns.has('attempts')) await tx.execute('ALTER TABLE tonarice_learning_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
        if (!jobColumns.has('lease_token')) await tx.execute('ALTER TABLE tonarice_learning_jobs ADD COLUMN lease_token TEXT');
        await tx.execute('CREATE INDEX IF NOT EXISTS tonarice_learning_thread ON tonarice_learning_jobs(thread_id, status, due_at, source_seq)');
        await tx.execute(`
            INSERT INTO tonarice_chat_sequence (message_id, thread_id)
            SELECT m.id, m.thread_id FROM "${TABLE_MESSAGES}" m
            WHERE NOT EXISTS (SELECT 1 FROM tonarice_chat_sequence s WHERE s.message_id = m.id)
            ORDER BY m."createdAt", m.id
        `);
    });
}

export interface ChatSequenceState { generation: number; coveredSeq: number; coveredOffset?: number; summary: string }

export async function readChatSequence(db: ChatDatabase, threadId: string) {
    return withChatTransaction(db, 'read', async tx => {
        const stateResult = await tx.execute({
            sql: 'SELECT generation, covered_seq AS coveredSeq, covered_offset AS coveredOffset, summary FROM tonarice_chat_context WHERE thread_id = ?',
            args: [threadId]
        });
        const stateRow = stateResult.rows[0];
        const state: ChatSequenceState = stateRow ? {
            generation: Number(stateRow.generation),
            coveredSeq: Number(stateRow.coveredSeq),
            coveredOffset: Number(stateRow.coveredOffset ?? 0),
            summary: String(stateRow.summary ?? '')
        } : { generation: 0, coveredSeq: 0, coveredOffset: 0, summary: '' };
        const sequenceResult = await tx.execute({
            sql: 'SELECT message_id AS id, seq FROM tonarice_chat_sequence WHERE thread_id = ? ORDER BY seq',
            args: [threadId]
        });
        const sequence = sequenceResult.rows.map(row => ({ id: String(row.id), seq: Number(row.seq) }));
        return { state, sequence };
    });
}

export async function saveChatSummary(
    db: ChatDatabase,
    threadId: string,
    previous: ChatSequenceState,
    coveredSeq: number,
    summary: string,
    coveredOffset = 0
): Promise<boolean> {
    const result = await db.execute({
        sql: `
            INSERT INTO tonarice_chat_context (thread_id, generation, covered_seq, covered_offset, summary)
            SELECT ?, ?, ?, ?, ? WHERE ? = COALESCE((SELECT generation FROM tonarice_chat_context WHERE thread_id = ?), 0)
            ON CONFLICT(thread_id) DO UPDATE SET covered_seq = excluded.covered_seq, covered_offset = excluded.covered_offset, summary = excluded.summary
            WHERE generation = excluded.generation AND covered_seq = ? AND covered_offset = ?
        `,
        args: [
            threadId, previous.generation, coveredSeq, coveredOffset, summary,
            previous.generation, threadId, previous.coveredSeq, previous.coveredOffset ?? 0
        ]
    });
    return result.rowsAffected === 1;
}
