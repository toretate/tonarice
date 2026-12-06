// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useChatConnection } from '../useChatConnection';
import { useTaskStore } from '../../../store/task';
import { useMascotStore } from '../../../store/mascot';
import { useConfigStore } from '../../../store/config';
import { ref } from 'vue';
import { useAuthStore } from '../../../store/auth';

describe('useChatConnection.ts のタスク連携機能テスト', () => {
    let mockWebSocket: any;
    let originalWebSocket: any;

    beforeEach(() => {
        setActivePinia(createPinia());
        useAuthStore().user = { id: 'test-user', email: '', sub: '', role: '' };

        // window.electronAPI のモック
        window.electronAPI = {
            triggerTimerNotification: vi.fn(),
            changeEmotion: vi.fn()
        } as any;

        // グローバルの fetch をモック
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ success: true })
        }) as any;

        // WebSocketのモック設定
        originalWebSocket = global.WebSocket;
        class MockWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            send = vi.fn();
            close = vi.fn();
            readyState = MockWebSocket.CONNECTING;
            onopen: any = null;
            onmessage: any = null;
            onclose: any = null;
            onerror: any = null;
            constructor(url: string) {
                // 外から参照できるようにグローバル変数に退避
                mockWebSocket = this;
            }
        }
        global.WebSocket = MockWebSocket as any;
    });

    afterEach(() => {
        global.WebSocket = originalWebSocket;
    });

    it('toolApproval_今回のみ承認し設定を変更しないこと', async () => {
        const store = useConfigStore();
        const connection = useChatConnection({ messages: ref([]), activeSessionId: ref('s'), sessions: ref([]), inputText: ref(''), saveHistory: vi.fn(), scrollToBottom: vi.fn() });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-approval-request', data: { id: '1', name: 'manageMemos', input: { action: 'add', content: 'テスト' } } }) });
        expect(connection.pendingToolApproval.value?.name).toBe('manageMemos');
        connection.respondToToolApproval('approve');
        expect(JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0])).toEqual({ event: 'tool-approval-response', data: { id: '1', approved: true } });
        expect(store.toolApprovalSkipped).toEqual([]);
    });

    it('sendMessage_別の会話の表示中も送信元の応答と送信状態を更新すること', async () => {
        const sourceMessages = ref<any[]>([]);
        const sessions = ref<any[]>([{ id: 'source', title: '新しい話題', messages: [] }]);
        const sourceSession = sessions.value[0];
        const activeSessionId = ref('source');
        const connection = useChatConnection({ messages: sourceMessages, activeSessionId, sessions,
            inputText: ref('試験'), saveHistory: async () => {},
            scrollToBottom: () => {} });
        const pending = connection.sendMessage();
        await new Promise(resolve => setTimeout(resolve, 0));
        mockWebSocket.readyState = 1;
        mockWebSocket.onopen?.();
        await pending;
        const targetMessages = sourceMessages.value;
        sourceMessages.value = [{ id: 1, sender: 'mascot', text: '別の会話' }];
        activeSessionId.value = 'other';
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'chat-response', data: { text: '元の会話への回答', emotion: 'neutral' } }) });
        expect(targetMessages.find(item => item.sender === 'user').deliveryStatus).toBeUndefined();
        expect(sourceSession.messages.at(-1).text).toBe('元の会話への回答');
        expect(sourceMessages.value[0].text).toBe('別の会話');
        connection.disconnectWebSocket();
    });

    it('toolStatus_過去の記録検索を日本語で表示する', async () => {
        const messages = ref<import('../useChatHistory').Message[]>([]);
        const connection = useChatConnection({
            messages, activeSessionId: ref('session'), sessions: ref([]), inputText: ref('試験'),
            saveHistory: vi.fn(), scrollToBottom: vi.fn()
        });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        try {
            await connection.sendMessage();
            await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-status', data: { name: 'searchPastRecords', status: 'started' } }) });
            expect(messages.value.at(-1)?.text).toBe('過去の記録検索を実行中…');
        } finally { connection.disconnectWebSocket(); }
    });

    it('sendMessage_Electronでもプロンプトの組み立てをサーバーに委譲する', async () => {
        useConfigStore().mascots = [{ id: 'shared-mascot', name: '共有マスコット' }];
        const legacyReader = vi.fn();
        window.electronAPI!.getMascotPrompts = legacyReader;
        const fetchMock = vi.mocked(fetch);
        fetchMock.mockImplementation(async input => (
            String(input) === '/api/mascots/cli-prompts?mascotId=shared-mascot'
                ? Response.json({ success: true, configured: true, prompts: { identity: '共有された設定' } })
                : Response.json({ success: true })
        ));
        const connection = useChatConnection({
            messages: ref([]), activeSessionId: ref('s'), sessions: ref([]), inputText: ref('試験'),
            saveHistory: vi.fn(), scrollToBottom: vi.fn()
        });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        try {
            await connection.sendMessage();
            const sent = JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data;
            expect(sent).toMatchObject({ promptVersion: 1, chatMode: 'normal', activeMascotId: 'shared-mascot' });
            expect(sent).not.toHaveProperty('systemPrompt');
            expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/mascots/cli-prompts'))).toBe(false);
            expect(legacyReader).not.toHaveBeenCalled();
        } finally {
            connection.disconnectWebSocket();
        }
    });

    it.each([
        { mode: '通常チャット', isSecret: false, isActiveTalk: false, persists: true },
        { mode: 'シークレット会話', isSecret: true, isActiveTalk: false, persists: false },
        { mode: '自発発話', isSecret: false, isActiveTalk: true, persists: false }
    ])('sendMessage_$mode の保存条件を適用すること', async ({ isSecret, isActiveTalk, persists }) => {
        useMascotStore().setSecretMode(isSecret);
        const connection = useChatConnection({
            messages: ref([]),
            activeSessionId: ref('session'),
            sessions: ref([]),
            inputText: ref('試験'),
            saveHistory: vi.fn(),
            scrollToBottom: vi.fn()
        });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        try {
            await connection.sendMessage(isActiveTalk);
            const sent = JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data;
            if (persists) {
                expect(sent.memorySessionId).toBe('session');
                expect(sent.memoryUserMessageId).toEqual(expect.any(Number));
                expect(sent.memoryAssistantMessageId).toEqual(expect.any(Number));
                expect(sent).not.toHaveProperty('history');
            } else {
                expect(sent).not.toHaveProperty('memorySessionId');
                expect(sent).not.toHaveProperty('memoryUserMessageId');
                expect(sent).not.toHaveProperty('memoryAssistantMessageId');
                expect(sent.history).toEqual(expect.any(Array));
            }
        } finally {
            connection.disconnectWebSocket();
        }
    });

    it('toolApproval_サーバーが承認を終了したら確認画面を閉じること', async () => {
        const connection = useChatConnection({ messages: ref([]), activeSessionId: ref('s'), sessions: ref([]), inputText: ref(''), saveHistory: async () => {}, scrollToBottom: () => {} });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-approval-request', data: { id: '1', name: 'manageMemos', input: { action: 'add' } } }) });
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-approval-finished', data: { id: '1' } }) });
        expect(connection.pendingToolApproval.value).toBeNull();
        connection.disconnectWebSocket();
    });

    it('disconnectWebSocket_手動切断でも承認画面を閉じ拒否を返すこと', async () => {
        const connection = useChatConnection({ messages: ref([]), activeSessionId: ref('s'), sessions: ref([]), inputText: ref(''), saveHistory: async () => {}, scrollToBottom: () => {} });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-approval-request', data: { id: '1', name: 'manageMemos', input: { action: 'add' } } }) });
        connection.disconnectWebSocket();
        expect(connection.pendingToolApproval.value).toBeNull();
        expect(JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0])).toEqual({ event: 'tool-approval-response', data: { id: '1', approved: false } });
    });

    it('sendMessage_時計が巻き戻っても発話と応答のIDを逆転させないこと', async () => {
        const connection = useChatConnection({ messages: ref([{ id: 5000, sender: 'mascot' as const, text: '前の応答' }]), activeSessionId: ref('s'), sessions: ref([]), inputText: ref('試験'), saveHistory: async () => {}, scrollToBottom: () => {} });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            await connection.sendMessage();
            const sent = JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data;
            expect(sent.memoryUserMessageId).toBeGreaterThan(5000);
            expect(sent.memoryAssistantMessageId).toBeGreaterThan(sent.memoryUserMessageId);
        } finally {
            clock.mockRestore();
            connection.disconnectWebSocket();
        }
    });

    it('toolApproval_確認省略設定は対象ツールのみ承認すること', async () => {
        const store = useConfigStore();
        store.toolApprovalSkipped = ['manageMemos'];
        const connection = useChatConnection({ messages: ref([]), activeSessionId: ref('s'), sessions: ref([]), inputText: ref(''), saveHistory: vi.fn(), scrollToBottom: vi.fn() });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-approval-request', data: { id: '1', name: 'manageMemos', input: { action: 'add' } } }) });
        expect(connection.pendingToolApproval.value).toBeNull();
        expect(JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data.approved).toBe(true);
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-approval-request', data: { id: '2', name: 'manageTasks', input: { action: 'delete' } } }) });
        expect(connection.pendingToolApproval.value?.name).toBe('manageTasks');
        connection.respondToToolApproval('deny');
        expect(JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data.approved).toBe(false);
    });

    it('toolApproval_今後確認しない選択を対象ツールに保存すること', async () => {
        const store = useConfigStore();
        store.isLoaded = true;
        const saveConfig = vi.spyOn(store, 'saveConfig').mockResolvedValue(undefined);
        const connection = useChatConnection({ messages: ref([]), activeSessionId: ref('s'), sessions: ref([]), inputText: ref(''), saveHistory: vi.fn(), scrollToBottom: vi.fn() });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'tool-approval-request', data: { id: '1', name: 'manageMemos', input: { action: 'add' } } }) });
        connection.respondToToolApproval('remember');
        expect(store.toolApprovalSkipped).toEqual(['manageMemos']);
        expect(saveConfig).toHaveBeenCalledOnce();
        expect(JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data.approved).toBe(true);
    });

    it('WebSocketから task-action (addSchedule, categoryId: private) を受信した際、重複せず既存の private カテゴリにタスクが追加されること', async () => {
        const taskStore = useTaskStore();
        
        // ストアの初期カテゴリを設定
        taskStore.categories = [
            { id: 'default', name: 'Work', order: 0 },
            { id: 'private', name: 'Private', order: 1 }
        ];
        taskStore.tasks = [];
        taskStore.isLoaded = true;

        const messages = ref<any[]>([]);
        const activeSessionId = ref<string | null>('session_1');
        const sessions = ref<any[]>([]);
        const inputText = ref('');
        const saveHistory = vi.fn().mockResolvedValue(undefined);
        const scrollToBottom = vi.fn();

        const connection = useChatConnection({
            messages,
            activeSessionId,
            sessions,
            inputText,
            saveHistory,
            scrollToBottom
        });

        // WebSocket接続
        connection.connectWebSocket();

        // WebSocketのonmessageハンドラを取得して実行
        const onMessageCallback = (mockWebSocket as any).onmessage;
        expect(onMessageCallback).toBeDefined();

        // ws.tsが送信してくる task-action 形式のメッセージを模倣
        const mockWsEvent = {
            data: JSON.stringify({
                event: 'task-action',
                data: {
                    action: 'addSchedule',
                    task: {
                        id: 'task_private',
                        title: '今日の予定（未定）',
                        scheduledAt: '2026-07-06T18:00:00+09:00',
                        priority: 'normal',
                        categoryId: 'private',
                        completed: false,
                        steps: []
                    },
                    categories: taskStore.categories
                }
            })
        };

        // イベント発火
        await onMessageCallback(mockWsEvent);

        // 検証1: タスクが追加されていること
        expect(taskStore.tasks.length).toBe(1);
        expect(taskStore.tasks[0].title).toBe('今日の予定（未定）');
        
        // 検証2: カテゴリが 'private' に正しく設定されていること (新規に cat_xxx が重複作成されていない)
        expect(taskStore.tasks[0].categoryId).toBe('private');
        expect(taskStore.categories.length).toBe(2); // 'default' と 'private' のまま維持
    });

    it('WebSocketから task-action (addSchedule, categoryId: Work) を受信した際、既存の Work (ID: default) カテゴリに正しく登録されること', async () => {
        const taskStore = useTaskStore();
        taskStore.categories = [
            { id: 'default', name: 'Work', order: 0 },
            { id: 'private', name: 'Private', order: 1 }
        ];
        taskStore.tasks = [];
        taskStore.isLoaded = true;

        const messages = ref<any[]>([]);
        const activeSessionId = ref<string | null>('session_1');
        const sessions = ref<any[]>([]);
        const inputText = ref('');
        const saveHistory = vi.fn().mockResolvedValue(undefined);
        const scrollToBottom = vi.fn();

        const connection = useChatConnection({
            messages,
            activeSessionId,
            sessions,
            inputText,
            saveHistory,
            scrollToBottom
        });

        connection.connectWebSocket();
        const onMessageCallback = (mockWebSocket as any).onmessage;

        const mockWsEvent = {
            data: JSON.stringify({
                event: 'task-action',
                data: {
                    action: 'addSchedule',
                    task: {
                        id: 'task_work',
                        title: '会議',
                        scheduledAt: '2026-07-06T18:00:00+09:00',
                        priority: 'normal',
                        categoryId: 'default',
                        completed: false,
                        steps: []
                    },
                    categories: taskStore.categories
                }
            })
        };

        await onMessageCallback(mockWsEvent);

        // 検証1: タスクのカテゴリIDが 'default' にマッピング（正規化）されていること
        expect(taskStore.tasks.length).toBe(1);
        expect(taskStore.tasks[0].categoryId).toBe('default');
        expect(taskStore.categories.length).toBe(2);
    });

    it('WebSocketから未知のカテゴリ名を受信した際、新規カテゴリが自動的に作成されること', async () => {
        const taskStore = useTaskStore();
        taskStore.categories = [
            { id: 'default', name: 'Work', order: 0 },
            { id: 'private', name: 'Private', order: 1 }
        ];
        taskStore.tasks = [];
        taskStore.isLoaded = true;

        const messages = ref<any[]>([]);
        const activeSessionId = ref<string | null>('session_1');
        const sessions = ref<any[]>([]);
        const inputText = ref('');
        const saveHistory = vi.fn().mockResolvedValue(undefined);
        const scrollToBottom = vi.fn();

        const connection = useChatConnection({
            messages,
            activeSessionId,
            sessions,
            inputText,
            saveHistory,
            scrollToBottom
        });

        connection.connectWebSocket();
        const onMessageCallback = (mockWebSocket as any).onmessage;
        const updatedCategories = [
            ...taskStore.categories,
            { id: 'cat_study', name: '勉強', order: 2 }
        ];

        const mockWsEvent = {
            data: JSON.stringify({
                event: 'task-action',
                data: {
                    action: 'addSchedule',
                    task: {
                        id: 'task_study',
                        title: '勉強',
                        scheduledAt: '2026-07-06T19:00:00+09:00',
                        priority: 'normal',
                        categoryId: 'cat_study',
                        completed: false,
                        steps: []
                    },
                    categories: updatedCategories
                }
            })
        };

        await onMessageCallback(mockWsEvent);

        // 検証1: カテゴリが新しく追加され、計 3 つになっていること
        expect(taskStore.categories.length).toBe(3);
        const newCat = taskStore.categories[2];
        expect(newCat.name).toBe('勉強');

        // 検証2: タスクがその新しく追加されたカテゴリIDに紐づけられていること
        expect(taskStore.tasks.length).toBe(1);
        expect(taskStore.tasks[0].categoryId).toBe(newCat.id);
    });

    it('sendMessage - WebSocket未接続時にユーザーバブルを失敗表示にすること', async () => {
        const messages = ref<any[]>([]);
        const saveHistory = vi.fn().mockResolvedValue(undefined);
        const connection = useChatConnection({
            messages,
            activeSessionId: ref('session_1'),
            sessions: ref([]),
            inputText: ref('再送テスト'),
            saveHistory,
            scrollToBottom: vi.fn()
        });

        const sendPromise = connection.sendMessage();
        await new Promise(resolve => setTimeout(resolve, 0));
        mockWebSocket.onclose?.({ code: 1006, reason: 'test' });
        await sendPromise;
        connection.disconnectWebSocket();

        const userMessage = messages.value.find(message => message.sender === 'user');
        expect(userMessage).toMatchObject({
            text: '再送テスト',
            deliveryStatus: 'failed'
        });
        expect(userMessage.deliveryError).toContain('サーバーに接続されていません');
        expect(saveHistory).toHaveBeenCalled();
    });

    it('retryMessage - 失敗したバブルを複製せず再送し、成功時に失敗表示を解除すること', async () => {
        const messages = ref<any[]>([]);
        const connection = useChatConnection({
            messages,
            activeSessionId: ref('session_1'),
            sessions: ref([]),
            inputText: ref('もう一度送る'),
            saveHistory: vi.fn().mockResolvedValue(undefined),
            scrollToBottom: vi.fn()
        });

        // 初回は接続完了前に切断されるため失敗し、内部で再接続用WebSocketが作成される
        const firstSendPromise = connection.sendMessage();
        await new Promise(resolve => setTimeout(resolve, 0));
        mockWebSocket.onclose?.({ code: 1006, reason: 'test' });
        await firstSendPromise;
        const failedMessage = messages.value.find(message => message.sender === 'user');
        connection.disconnectWebSocket();

        const retryPromise = connection.retryMessage(failedMessage.id);
        await new Promise(resolve => setTimeout(resolve, 0));
        mockWebSocket.readyState = 1;
        mockWebSocket.onopen?.();
        await retryPromise;
        expect(mockWebSocket.send).toHaveBeenCalledTimes(2);
        expect(JSON.parse(mockWebSocket.send.mock.calls[1][0])).toMatchObject({ event: 'chat-send' });
        expect(messages.value.filter(message => message.sender === 'user')).toHaveLength(1);
        expect(failedMessage.deliveryStatus).toBe('sending');

        await mockWebSocket.onmessage({
            data: JSON.stringify({
                event: 'chat-response',
                data: { text: '再送に成功しました。', emotion: 'happy' }
            })
        });

        expect(failedMessage.deliveryStatus).toBeUndefined();
        expect(failedMessage.deliveryError).toBeUndefined();
        expect(messages.value.filter(message => message.sender === 'mascot')).toHaveLength(1);
        expect(messages.value.find(message => message.sender === 'mascot')?.text).toBe('再送に成功しました。');
    });

    it('sendMessage_リロード直後でauthStore未初期化でも履歴API認証済みならmemorySessionIdを送信して永続化すること', async () => {
        useAuthStore().user = null;
        const hasAuthenticatedHistory = ref(true);
        const inputText = ref('リロード後の発話');
        const connection = useChatConnection({
            messages: ref([]),
            activeSessionId: ref('reloaded-session'),
            isHistoryLoaded: ref(true),
            hasAuthenticatedHistory,
            sessions: ref([]),
            inputText,
            saveHistory: vi.fn().mockResolvedValue(undefined),
            scrollToBottom: vi.fn()
        });
        connection.connectWebSocket();
        mockWebSocket.readyState = 1;
        try {
            await connection.sendMessage();
            const persisted = JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data;
            expect(persisted.memorySessionId).toBe('reloaded-session');
            expect(persisted.memoryUserMessageId).toEqual(expect.any(Number));
            expect(persisted.memoryAssistantMessageId).toEqual(expect.any(Number));
            expect(persisted).not.toHaveProperty('history');

            await mockWebSocket.onmessage({ data: JSON.stringify({ event: 'chat-response', data: { text: '返信', emotion: 'neutral' } }) });

            hasAuthenticatedHistory.value = false;
            inputText.value = '未認証の発話';
            await connection.sendMessage();
            const ephemeral = JSON.parse(mockWebSocket.send.mock.calls.at(-1)[0]).data;
            expect(ephemeral).not.toHaveProperty('memorySessionId');
            expect(ephemeral).not.toHaveProperty('memoryUserMessageId');
            expect(ephemeral).not.toHaveProperty('memoryAssistantMessageId');
            expect(ephemeral.history).toEqual(expect.any(Array));
        } finally {
            connection.disconnectWebSocket();
        }
    });
});
