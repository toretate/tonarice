import type { MastraChatHistoryItem } from './chat-input';
import { appendMemoryTurn, listMemoryMessages, lockMemoryThread, memoryMessageId, memoryMessageText } from './memory-history';
import { createMemoryIdentity, getMemoryStore } from './memory-store';
import { getChatDatabase, readChatSequence, type ChatDatabase, type ChatSequenceState } from './chat-sequence';
import type { OrderedChatMessage } from './thread-summary';
import type { LearningMetadata } from './learning-jobs';

interface MemoryTurnInput {
    memorySessionId?: unknown;
    memoryUserMessageId?: unknown;
    memoryAssistantMessageId?: unknown;
    activeMascotId?: unknown;
}

type MemoryTurn = { kind: 'transient' } | { kind: 'rejected'; message: string } | {
    kind: 'persistent';
    history: MastraChatHistoryItem[];
    lastActivityAt?: number;
    context: { db: ChatDatabase; threadId: string; state: ChatSequenceState; messages: OrderedChatMessage[] } | undefined;
    savedReply: string | undefined;
    save: (message: string, reply: string, attachments: unknown, learning?: LearningMetadata, sanitized?: boolean) => Promise<void>;
    release: () => void;
};

function isScopeId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 200;
}

function isDisplayId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 1 && value <= 8640000000000000;
}

function selectAttachments(attachments: unknown) {
    if (!Array.isArray(attachments)) return;
    return attachments.flatMap(item =>
        (item?.type === 'image' || item?.type === 'file') && typeof item.name === 'string'
        && typeof item.url === 'string' && item.url.startsWith('data:')
            ? [{ type: item.type, name: item.name, url: item.url }] : []
    );
}

/** 履歴を使う発話だけ会話をロックし、読み込みから保存まで同じ処理で扱う。 */
export async function openChatMemoryTurn(userId: string, input: MemoryTurnInput): Promise<MemoryTurn> {
    const { memorySessionId, activeMascotId, memoryUserMessageId, memoryAssistantMessageId } = input;
    if (memorySessionId === undefined) return { kind: 'transient' };
    if (userId === 'anonymous' || !isScopeId(memorySessionId) || !isScopeId(activeMascotId)
        || !isDisplayId(memoryUserMessageId) || !isDisplayId(memoryAssistantMessageId)
        || memoryAssistantMessageId <= memoryUserMessageId) {
        return { kind: 'rejected', message: '履歴を保存する会話を特定できません。' };
    }

    const scope = { userId, mascotId: activeMascotId, sessionId: memorySessionId, isSecret: false };
    const release = lockMemoryThread(scope);
    if (!release) return { kind: 'rejected', message: 'この会話は別の処理を実行中です。' };

    try {
        const { memory } = getMemoryStore();
        const stored = await listMemoryMessages(memory, scope);
        const db = await getChatDatabase(memory);
        const previousReply = stored.find(item => item.role === 'assistant' && item.id === memoryMessageId(scope, memoryAssistantMessageId));
        const currentUserMessageId = memoryMessageId(scope, memoryUserMessageId);
        const conversation = stored.filter(item => (item.role === 'assistant' || item.role === 'user') && item.id !== currentUserMessageId);
        const lastActivityAt = conversation.reduce<number | undefined>((latest, item) => {
            const savedAt = item.content.metadata?.savedAt;
            const time = typeof savedAt === 'number' && Number.isFinite(savedAt) ? savedAt : item.createdAt.getTime();
            return Math.max(latest ?? 0, time);
        }, undefined);
        const history = conversation.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .flatMap(item => {
                const text = memoryMessageText(item);
                if (item.role === 'assistant' && !text) return [];
                return [{
                    sender: item.role === 'user' ? 'user' : 'mascot',
                    text,
                    ...(item.role === 'assistant' ? { sanitized: true } : {})
                }];
            })
            .slice(-10);
        const { thread: threadId } = createMemoryIdentity(scope.userId, scope.mascotId, scope.sessionId, false);
        const sequence = db ? await readChatSequence(db, threadId) : undefined;
        const byId = new Map(stored.map(item => [item.id, item]));
        const context = db && sequence ? {
            db, threadId, state: sequence.state,
            messages: sequence.sequence.flatMap((entry): OrderedChatMessage[] => {
                const item = byId.get(entry.id);
                if (!item || item.id === currentUserMessageId || (item.role !== 'assistant' && item.role !== 'user')) return [];
                const text = memoryMessageText(item);
                if (item.role === 'assistant' && !text) return [];
                return [{
                    ...entry,
                    sender: item.role === 'user' ? 'user' : 'mascot',
                    text,
                    ...(item.role === 'assistant' ? { sanitized: true } : {})
                }];
            })
        } : undefined;
        return {
            kind: 'persistent',
            history,
            lastActivityAt,
            context,
            savedReply: previousReply
                ? (memoryMessageText(previousReply) || 'ごめんね、うまく応答を作れなかったみたい…。もう一度話しかけてくれる？')
                : undefined,
            save: (message, reply, attachments, learning, sanitized = true) => appendMemoryTurn(memory, scope, {
                userId: memoryUserMessageId,
                assistantId: memoryAssistantMessageId,
                message,
                reply,
                attachments: selectAttachments(attachments), learning, sanitized
            }),
            release
        };
    } catch (error) {
        release();
        throw error;
    }
}
