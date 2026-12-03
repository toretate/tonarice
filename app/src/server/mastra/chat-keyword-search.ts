import { TABLE_MESSAGES, TABLE_THREADS } from '@mastra/core/storage';
import { executeChatSql, withChatTransaction, type ChatDatabase, type ChatTransaction } from './chat-sequence';
import { createMemoryIdentity } from './memory-store';
import { searchMemosFromDb } from '../utils/memos-service';
import { searchTasksFromDb } from '../utils/tasks-service';
import { stripModelThoughtBlocks } from '../utils/model-thought-sanitizer';

export interface KeywordHit {
    kind: 'conversation' | 'memo' | 'task';
    id: string;
    text: string;
    sessionId?: string;
    title?: string;
}

const SEARCH_INDEX_VERSION = 2;
const MAX_HIT_TEXT_CHARS = 600;
const MAX_TOOL_RESULTS_CHARS = 3600;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const wordSegments = new Intl.Segmenter('ja', { granularity: 'word' });
const ignored = new Set(['これ', 'それ', '前', 'どこ', 'いつ', '何', '教え', '探し', 'ます', 'する', 'した', '最初', '前回', 'について']);

export function keywordTerms(query: string) {
    return [...new Set(normalize(query).split(/[^\p{L}\p{N}_ー]+/u).flatMap(part => {
        if (!part) return [];
        const words = [...wordSegments.segment(part)].filter(value => value.isWordLike && !ignored.has(value.segment));
        return words.length > 1 ? [part, ...words.map(value => value.segment).filter(word => [...word].length >= 2)] : [part];
    }))].slice(0, 12);
}

async function initializeSearch(tx: ChatTransaction) {
    await executeChatSql(tx, `
        CREATE TABLE IF NOT EXISTS tonarice_keyword_checkpoint (
            resource_id TEXT PRIMARY KEY,
            seq INTEGER NOT NULL,
            version INTEGER NOT NULL DEFAULT 2
        );
        CREATE TABLE IF NOT EXISTS tonarice_keyword_document (
            seq INTEGER PRIMARY KEY,
            message_id TEXT UNIQUE NOT NULL,
            resource_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            normalized TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS tonarice_keyword_resource ON tonarice_keyword_document(resource_id, seq);
        CREATE VIRTUAL TABLE IF NOT EXISTS tonarice_keyword_fts USING fts5(normalized, tokenize = 'trigram');
        CREATE TRIGGER IF NOT EXISTS tonarice_keyword_document_insert AFTER INSERT ON tonarice_keyword_document
        BEGIN
            INSERT INTO tonarice_keyword_fts (rowid, normalized) VALUES (NEW.seq, NEW.normalized);
        END;
        CREATE TRIGGER IF NOT EXISTS tonarice_keyword_document_delete AFTER DELETE ON tonarice_keyword_document
        BEGIN
            DELETE FROM tonarice_keyword_fts WHERE rowid = OLD.seq;
        END;
        CREATE TRIGGER IF NOT EXISTS tonarice_keyword_document_update AFTER UPDATE OF normalized ON tonarice_keyword_document
        BEGIN
            DELETE FROM tonarice_keyword_fts WHERE rowid = OLD.seq;
            INSERT INTO tonarice_keyword_fts (rowid, normalized) VALUES (NEW.seq, NEW.normalized);
        END;
        CREATE TRIGGER IF NOT EXISTS tonarice_keyword_delete_source AFTER DELETE ON "${TABLE_MESSAGES}"
        BEGIN
            DELETE FROM tonarice_keyword_document WHERE message_id = OLD.id;
        END;
        CREATE TRIGGER IF NOT EXISTS tonarice_keyword_update_source AFTER UPDATE OF content ON "${TABLE_MESSAGES}"
        WHEN OLD.content IS NOT NEW.content
        BEGIN
            DELETE FROM tonarice_keyword_document WHERE message_id = OLD.id;
            UPDATE tonarice_keyword_checkpoint SET seq = 0 WHERE resource_id = OLD."resourceId";
        END;
    `);
    const checkpointInfo = await tx.execute('PRAGMA table_info(tonarice_keyword_checkpoint)');
    const checkpointColumns = new Set(checkpointInfo.rows.map(column => String(column.name)));
    if (!checkpointColumns.has('version')) {
        await tx.execute('ALTER TABLE tonarice_keyword_checkpoint ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
        // 旧版スキーマで思考テキスト混入のまま作られた索引を破棄して再構築する。
        await tx.execute('DELETE FROM tonarice_keyword_document');
    }
    const outdated = await tx.execute({
        sql: 'SELECT resource_id FROM tonarice_keyword_checkpoint WHERE version < ?',
        args: [SEARCH_INDEX_VERSION]
    });
    if (outdated.rows.length > 0) {
        await tx.execute({
            sql: 'DELETE FROM tonarice_keyword_document WHERE resource_id IN (SELECT resource_id FROM tonarice_keyword_checkpoint WHERE version < ?)',
            args: [SEARCH_INDEX_VERSION]
        });
        await tx.execute({
            sql: 'UPDATE tonarice_keyword_checkpoint SET seq = 0, version = ? WHERE version < ?',
            args: [SEARCH_INDEX_VERSION, SEARCH_INDEX_VERSION]
        });
    }
}

function sourceText(content: string, role?: string) {
    try {
        const value = JSON.parse(content) as {
            parts?: { type: string; text?: string }[];
            metadata?: { sanitized?: boolean };
        };
        const text = value.parts?.flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n') ?? '';
        return role === 'assistant' && value.metadata?.sanitized !== true ? stripModelThoughtBlocks(text) : text;
    } catch { return ''; }
}

async function indexResource(tx: ChatTransaction, resource: string, signal?: AbortSignal) {
    const afterResult = await tx.execute({
        sql: 'SELECT seq FROM tonarice_keyword_checkpoint WHERE resource_id = ?',
        args: [resource]
    });
    let seq = afterResult.rows[0] ? Number(afterResult.rows[0].seq) : 0;
    const deadline = performance.now() + 600;
    while (performance.now() < deadline) {
        const batchResult = await tx.execute({
            sql: `
                SELECT s.seq, s.message_id, s.thread_id, m.role, m.content
                FROM tonarice_chat_sequence s JOIN "${TABLE_MESSAGES}" m ON m.id = s.message_id
                JOIN "${TABLE_THREADS}" t ON t.id = s.thread_id
                WHERE s.seq > ? AND m.role IN ('user', 'assistant') AND t."resourceId" = ? AND m."resourceId" = ?
                ORDER BY s.seq LIMIT 500
            `,
            args: [seq, resource, resource]
        });
        const rows = batchResult.rows;
        for (const row of rows) {
            signal?.throwIfAborted();
            if (performance.now() > deadline) break;
            seq = Number(row.seq);
            await tx.execute({
                sql: `
                    INSERT INTO tonarice_keyword_document (seq, message_id, resource_id, thread_id, normalized) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(seq) DO UPDATE SET normalized = excluded.normalized WHERE normalized IS NOT excluded.normalized
                `,
                args: [seq, String(row.message_id), resource, String(row.thread_id), normalize(sourceText(String(row.content), String(row.role)))]
            });
        }
        if (rows.length < 500) break;
    }
    await tx.execute({
        sql: `
            INSERT INTO tonarice_keyword_checkpoint (resource_id, seq, version) VALUES (?, ?, ?)
            ON CONFLICT(resource_id) DO UPDATE SET seq = MAX(seq, excluded.seq), version = excluded.version
        `,
        args: [resource, seq, SEARCH_INDEX_VERSION]
    });
}

export async function searchConversationKeywords(
    db: ChatDatabase,
    owner: string,
    mascot: string,
    currentThread: string,
    terms: string[],
    signal?: AbortSignal
): Promise<KeywordHit[]> {
    const normalizedTerms = terms.map(normalize).filter(Boolean);
    if (!normalizedTerms.length) return [];
    const { resource } = createMemoryIdentity(owner, mascot, 'search', false);
    const long = normalizedTerms.filter(term => [...term].length >= 3);
    const short = normalizedTerms.filter(term => [...term].length < 3);
    const deadline = performance.now() + 1200;
    return withChatTransaction(db, 'write', async tx => {
        signal?.throwIfAborted();
        await initializeSearch(tx);
        await indexResource(tx, resource, signal);
        if (performance.now() > deadline) return [];
        const where: string[] = [];
        const args: (number | string)[] = [];
        if (long.length) {
            where.push('d.seq IN (SELECT rowid FROM tonarice_keyword_fts WHERE tonarice_keyword_fts MATCH ?)');
            args.push(long.map(term => '"' + term.replace(/"/g, '""') + '"').join(' OR '));
        }
        if (short.length) {
            where.push('(' + short.map(() => 'instr(d.normalized, ?) > 0').join(' OR ') + ')');
            args.push(...short);
        }
        // 索引の内容は返さず、サニタイズ済みの原文で再照合・順位付けして返す。
        const score = normalizedTerms.map(() => '(instr(d.normalized, ?) > 0)').join(' + ');
        const rowsResult = await tx.execute({
            sql: `
                SELECT d.seq, d.message_id AS id, m.role, m.content, t.title, json_extract(t.metadata, '$.sessionId') AS session_id,
                    ${score} AS matches
                FROM tonarice_keyword_document d
                JOIN "${TABLE_MESSAGES}" m ON m.id = d.message_id AND m.thread_id = d.thread_id AND m."resourceId" = d.resource_id
                JOIN "${TABLE_THREADS}" t ON t.id = d.thread_id AND t."resourceId" = d.resource_id
                WHERE d.resource_id = ? AND d.thread_id <> ? AND (${where.join(' OR ')})
                ORDER BY matches DESC, d.seq DESC LIMIT 24
            `,
            args: [...normalizedTerms, resource, currentThread, ...args]
        });
        return rowsResult.rows
            .map(row => {
                const cleaned = sourceText(String(row.content), String(row.role));
                const normalizedCleaned = normalize(cleaned);
                const actualMatches = normalizedTerms.reduce(
                    (sum, term) => sum + (normalizedCleaned.includes(term) ? 1 : 0),
                    0
                );
                return {
                    seq: Number(row.seq),
                    actualMatches,
                    hit: {
                        kind: 'conversation' as const,
                        id: String(row.id),
                        text: cleaned.slice(0, 600),
                        title: typeof row.title === 'string' ? row.title : undefined,
                        sessionId: typeof row.session_id === 'string' ? row.session_id : undefined
                    }
                };
            })
            .filter(entry => entry.hit.text.length > 0 && entry.actualMatches > 0)
            .sort((a, b) => b.actualMatches - a.actualMatches || b.seq - a.seq)
            .slice(0, 8)
            .map(entry => entry.hit);
    });
}

function findFirstMatchOffset(text: string, terms: readonly string[]): number {
    const lower = text.toLowerCase();
    let best = -1;
    for (const term of terms) {
        if (!term) continue;
        const index = lower.indexOf(term.toLowerCase());
        if (index >= 0 && (best < 0 || index < best)) best = index;
    }
    if (best >= 0) return best;
    for (let index = 0; index < text.length; index++) {
        const window = normalize(text.slice(index, index + 64));
        if (terms.some(term => term && window.includes(term))) return index;
    }
    return 0;
}

/** 検索語周辺のコンテキストを最大文字数以内に抜粋する。 */
function excerptMatchingText(text: string, terms: readonly string[], maxChars = MAX_HIT_TEXT_CHARS): string {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    if (maxChars === 1) return '…';

    const matchIndex = findFirstMatchOffset(text, terms);
    const leadContext = Math.floor(maxChars * 0.25);
    let start = Math.max(0, matchIndex - leadContext);
    if (start > 0 && start < text.length) {
        const code = text.charCodeAt(start);
        if (code >= 0xDC00 && code <= 0xDFFF) start++;
    }

    if (start + maxChars >= text.length) {
        const tailStart = Math.max(0, text.length - (maxChars - 1));
        const adjusted = tailStart > 0 && text.charCodeAt(tailStart) >= 0xDC00 && text.charCodeAt(tailStart) <= 0xDFFF
            ? tailStart + 1
            : tailStart;
        return (adjusted > 0 ? '…' : '') + text.slice(adjusted);
    }

    const prefix = start > 0 ? '…' : '';
    const sliceLen = maxChars - prefix.length - 1;
    let end = Math.min(text.length, start + sliceLen);
    if (end > start && end < text.length && text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF) {
        end--;
    }
    return prefix + text.slice(start, end) + '…';
}

/** 検索ツール全体の返却文字数を上限内に収める。 */
export function limitKeywordHits(hits: readonly KeywordHit[], maxTotalChars = MAX_TOOL_RESULTS_CHARS): KeywordHit[] {
    const limited: KeywordHit[] = [];
    let remaining = maxTotalChars;
    for (const hit of hits) {
        if (remaining <= 0) break;
        if (hit.text.length <= remaining) {
            limited.push(hit);
            remaining -= hit.text.length;
            continue;
        }
        if (remaining >= 64) {
            limited.push({ ...hit, text: excerptMatchingText(hit.text, [], remaining) });
        }
        break;
    }
    return limited;
}

export function searchSharedKeywords(owner: string, terms: string[]): KeywordHit[] {
    const normalizedTerms = terms.map(normalize).filter(Boolean);
    if (!normalizedTerms.length) return [];
    const memos: KeywordHit[] = searchMemosFromDb(owner).map(item => ({
        kind: 'memo', id: item.id, text: item.content ?? ''
    }));
    const tasks: KeywordHit[] = searchTasksFromDb(owner).map((item: { id: string; title?: string; description?: string }) => ({
        kind: 'task', id: item.id, text: [item.title, item.description].filter(Boolean).join('\n')
    }));
    return [memos, tasks].flatMap(source => source.map(item => {
        const text = normalize(item.text);
        const matches = normalizedTerms.reduce((count, term) => count + (text.includes(term) ? 1 : 0), 0);
        return matches ? { item, matches } : [];
    }).flat())
        .sort((a, b) => b.matches - a.matches)
        .slice(0, 8)
        .map(entry => ({
            ...entry.item,
            text: excerptMatchingText(entry.item.text, normalizedTerms, MAX_HIT_TEXT_CHARS)
        }));
}
