import { randomUUID } from 'node:crypto';
import { TABLE_MESSAGES } from '@mastra/core/storage';
import { withChatTransaction, type ChatDatabase, type ChatTransaction } from './chat-sequence';

interface LearningJob {
    source_id: string;
    user_id: string;
    mascot_id: string;
    thread_id: string;
    source_seq: number;
    observed_at: number;
    model_settings: string;
}
export interface LearningEvidence {
    id: string;
    seq: number;
    observedAt: number;
    text: string;
}
interface LearningBatch {
    token: string;
    head: LearningJob;
    ids: string[];
    evidence: LearningEvidence[];
}

const limit = 3000;
const maxAttempts = 3;
const available = "j.status IN ('pending', 'pending_credentials', 'running') AND j.due_at <= ?";

function fitEvidence(text: string, budget: number) {
    const chars: string[] = [];
    for (const char of text) {
        budget -= JSON.stringify(char).length - 2;
        if (budget < 0) break;
        chars.push(char);
    }
    return chars.join('');
}

export async function claimLearningBatch(db: ChatDatabase, now = Date.now()): Promise<LearningBatch | undefined> {
    return withChatTransaction(db, 'write', async tx => {
        const headResult = await tx.execute({
            sql: `
                SELECT j.* FROM tonarice_learning_jobs j
                WHERE ${available} AND NOT EXISTS (
                    SELECT 1 FROM tonarice_learning_jobs r WHERE r.thread_id = j.thread_id
                    AND r.status = 'running' AND r.due_at > ?
                )
                ORDER BY j.due_at, j.source_seq LIMIT 1
            `,
            args: [now, now]
        });
        const headRow = headResult.rows[0];
        if (!headRow) return;
        const head: LearningJob = {
            source_id: String(headRow.source_id),
            user_id: String(headRow.user_id),
            mascot_id: String(headRow.mascot_id),
            thread_id: String(headRow.thread_id),
            source_seq: Number(headRow.source_seq),
            observed_at: Number(headRow.observed_at),
            model_settings: String(headRow.model_settings)
        };
        const rowsResult = await tx.execute({
            sql: `
                SELECT j.*, substr((
                    SELECT group_concat(json_extract(part.value, '$.text'), char(10))
                    FROM json_each(m.content, '$.parts') part WHERE json_extract(part.value, '$.type') = 'text'
                ), 1, ?) AS evidence
                FROM tonarice_learning_jobs j
                JOIN "${TABLE_MESSAGES}" m ON m.id = j.source_id AND m.thread_id = j.thread_id AND m.role = 'user'
                WHERE ${available} AND j.user_id = ? AND j.mascot_id = ? AND j.thread_id = ?
                ORDER BY j.source_seq LIMIT 24
            `,
            args: [limit, now, head.user_id, head.mascot_id, head.thread_id]
        });
        const ids: string[] = [];
        const evidence: LearningEvidence[] = [];
        let remaining = limit - '{"userEvidence":[]}'.length;
        for (const row of rowsResult.rows) {
            const content = typeof row.evidence === 'string' ? row.evidence.trim() : '';
            const index = evidence.length + 1;
            const size = JSON.stringify({ index, text: content }).length + 1;
            if (content && evidence.length && size > remaining) break;
            ids.push(String(row.source_id));
            if (content) {
                const overhead = JSON.stringify({ index, text: '' }).length + 1;
                const text = size <= remaining ? content : fitEvidence(content, remaining - overhead);
                evidence.push({ id: String(row.source_id), seq: Number(row.source_seq), observedAt: Number(row.observed_at), text });
                remaining -= JSON.stringify({ index, text }).length + 1;
            }
        }
        if (!ids.length) return;
        const token = randomUUID();
        const dueAt = now + 45000;
        for (const id of ids) {
            await tx.execute({
                sql: "UPDATE tonarice_learning_jobs SET status = 'running', due_at = ?, lease_token = ? WHERE source_id = ?",
                args: [dueAt, token, id]
            });
        }
        return { token, head, ids, evidence };
    });
}

export async function finishLearningBatch(db: ChatDatabase, token: string, status: string, delay = 0, failed = false): Promise<void> {
    await db.execute({
        sql: `
            UPDATE tonarice_learning_jobs SET
                status = CASE WHEN ? AND attempts + 1 >= ? THEN 'failed' ELSE ? END,
                attempts = attempts + ?, due_at = ?, lease_token = NULL
            WHERE lease_token = ? AND status = 'running'
        `,
        args: [Number(failed), maxAttempts, status, Number(failed), Date.now() + delay, token]
    });
}

export async function canCommitLearningBatch(db: ChatDatabase, batch: LearningBatch, generation: number, chosen: string): Promise<boolean> {
    return withChatTransaction(db, 'read', async tx => {
        const claimedResult = await tx.execute({
            sql: `
                SELECT COUNT(*) AS count FROM tonarice_learning_jobs j
                JOIN "${TABLE_MESSAGES}" m ON m.id = j.source_id AND m.thread_id = j.thread_id
                LEFT JOIN tonarice_chat_context c ON c.thread_id = j.thread_id
                WHERE j.lease_token = ? AND j.status = 'running' AND COALESCE(c.generation, 0) = ? AND j.due_at > ?
            `,
            args: [batch.token, generation, Date.now()]
        });
        const count = Number(claimedResult.rows[0]?.count ?? 0);
        return count === batch.ids.length && await latestLearningModel(tx, batch.head.user_id, batch.head.mascot_id) === chosen;
    });
}

export async function latestLearningModel(db: ChatDatabase | ChatTransaction, owner: string, mascot: string): Promise<string | undefined> {
    const result = await db.execute({
        sql: 'SELECT model_settings FROM tonarice_learning_jobs WHERE user_id = ? AND mascot_id = ? ORDER BY source_seq DESC LIMIT 1',
        args: [owner, mascot]
    });
    const value = result.rows[0]?.model_settings;
    return typeof value === 'string' ? value : undefined;
}
