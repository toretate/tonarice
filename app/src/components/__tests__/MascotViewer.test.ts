// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import MascotViewer from '../MascotViewer.vue';
import { useConfigStore } from '../../store/config';
import { useMascotStore } from '../../store/mascot';

const { mockAssetsLoad, mockAssetsBackgroundLoad, mockAssetsUnload, mockSprites } = vi.hoisted(() => ({
    mockAssetsLoad: vi.fn(),
    mockAssetsBackgroundLoad: vi.fn(),
    mockAssetsUnload: vi.fn(),
    mockSprites: [] as any[]
}));

// PixiJS のモック
vi.mock('pixi.js', () => {
    return {
        Application: class {
            init() { return Promise.resolve(); }
            stage = { addChild: () => {} };
            destroy() {}
        },
        Container: class {
            addChild() {}
            destroy() {}
        },
        Sprite: class {
            constructor() { mockSprites.push(this); }
            texture = {};
            anchor = { set: () => {} };
            scale = {
                x: 1,
                y: 1,
                set: function(value: number) { this.x = value; this.y = value; }
            };
            rotation = 0;
            visible = true;
        },
        Assets: {
            load: mockAssetsLoad,
            backgroundLoad: mockAssetsBackgroundLoad,
            unload: mockAssetsUnload
        },
        Texture: {
            EMPTY: {}
        }
    };
});

describe('MascotViewer.vue - ドラッグ＆ドロップテスト', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        mockAssetsLoad.mockReset().mockResolvedValue({ width: 100, height: 100 });
        mockAssetsBackgroundLoad.mockReset().mockResolvedValue(undefined);
        mockAssetsUnload.mockReset().mockResolvedValue(undefined);
        mockSprites.length = 0;
        
        useConfigStore().isLoaded = true;

        // window.electronAPI のモック
        window.electronAPI = {
            dragWindow: vi.fn(),
            setIgnoreMouseEvents: vi.fn(),
            toggleChat: vi.fn(),
            onTimerTrigger: vi.fn().mockReturnValue(() => {}),
            getAppConfig: vi.fn().mockResolvedValue({ mascotScale: 1.0, windowMode: 'split' }),
            onApplyPreviewState: vi.fn().mockReturnValue(() => {}),
            onChatToggled: vi.fn().mockReturnValue(() => {}),
            onEmotionChanged: vi.fn().mockReturnValue(() => {}),
            onConfigUpdated: vi.fn().mockReturnValue(() => {}),
        } as any;
    });

    it('マスコットキャラクター上でmousedownしてドラッグしたとき、dragWindow IPCイベントが呼ばれること', async () => {
        const wrapper = mount(MascotViewer);

        const mascotChar = wrapper.find('.mascot-character');
        expect(mascotChar.exists()).toBe(true);

        // 1. ドラッグ開始 (mousedown)
        await mascotChar.trigger('mousedown', {
            button: 0,
            screenX: 100,
            screenY: 100,
        });

        expect(window.electronAPI!.dragWindow).toHaveBeenNthCalledWith(1, {
            dx: 0,
            dy: 0,
            isStart: true
        });

        // 2. ドラッグ移動 (mousemove)
        const moveEvent = new MouseEvent('mousemove', {
            screenX: 120,
            screenY: 130,
            buttons: 1, // ドラッグ中であることを示すために必要
        });
        window.dispatchEvent(moveEvent);

        // dragWindow が正しい差分 { dx: 20, dy: 30 } で呼ばれたことを確認
        expect(window.electronAPI!.dragWindow).toHaveBeenNthCalledWith(2, {
            dx: 20,
            dy: 30
        });

        // 3. ドラッグ終了 (mouseup)
        const upEvent = new MouseEvent('mouseup');
        window.dispatchEvent(upEvent);

        expect(window.electronAPI!.dragWindow).toHaveBeenNthCalledWith(3, {
            dx: 0,
            dy: 0,
            isEnd: true
        });

        wrapper.unmount();
    });

    it('画像パスの版数だけが変わった場合も新しいURLをロードすること', async () => {
        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'テストマスコット',
            avatar: '🤖',
            profile: '',
            currentOutfitId: 'outfit-1',
            assets: {
                outfits: [{
                    id: 'outfit-1',
                    name: '通常衣装',
                    path: '/mascots/users/user-1/mascot-1/outfits/body.png?v=version-1',
                    expressions: []
                }],
                expressions: [],
                poses: []
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} }
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 120));

        expect(mockAssetsLoad).toHaveBeenCalledWith(expect.stringContaining('body.png?v=version-1'));

        configStore.mascots[0].assets.outfits[0].path =
            '/mascots/users/user-1/mascot-1/outfits/body.png?v=version-2';
        await nextTick();
        await new Promise(resolve => setTimeout(resolve, 120));

        expect(mockAssetsLoad).toHaveBeenCalledWith(expect.stringContaining('body.png?v=version-2'));
        wrapper.unmount();
    });

    it('currentBodyPath_衣装に表情とnofaceがある場合は衣装固有nofaceを表示すること', async () => {
        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'テストマスコット',
            avatar: '🤖',
            profile: '',
            currentOutfitId: 'outfit-1',
            defaultExpressionId: 'expr-normal',
            assets: {
                outfits: [{
                    id: 'outfit-1',
                    name: '通常衣装',
                    path: '/mascots/body.png',
                    nofacePath: '/mascots/outfits/outfit-1/noface.png',
                    expressions: [{ id: 'expr-normal', name: '通常', path: '/mascots/parts-normal.png' }]
                }],
                expressions: [],
                poses: []
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} }
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 120));

        expect(mockAssetsLoad).toHaveBeenCalledWith(expect.stringContaining('/outfits/outfit-1/noface.png'));
        expect(mockAssetsLoad).toHaveBeenCalledWith(expect.stringContaining('/parts-normal.png'));
        wrapper.unmount();
    });

    it('applyExpressionTransform_元衣装ピクセルの位置をnoface表示倍率で変換すること', async () => {
        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1', name: 'テストマスコット', avatar: '🤖', profile: '',
            currentOutfitId: 'outfit-1', defaultExpressionId: 'expr-normal',
            assets: {
                outfits: [{
                    id: 'outfit-1', name: '通常衣装', path: '/mascots/body.png',
                    nofacePath: '/mascots/outfits/outfit-1/noface.png',
                    expressions: [{
                        id: 'expr-normal', name: '通常', path: '/mascots/parts-normal.png',
                        offsetX: 18, offsetY: -514, scale: 1.16
                    }]
                }],
                expressions: [], poses: []
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} }
        }] as any;
        configStore.activeMascotId = 'mascot-1';
        mockAssetsLoad.mockImplementation((url: string) => Promise.resolve(
            url.includes('noface.png')
                ? { width: 1536, height: 1920 }
                : { width: 227, height: 189 }
        ));

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 120));

        const expressionSprite = mockSprites[1];
        const bodyScale = 640 / 1920;
        expect(expressionSprite.x).toBeCloseTo(256 + 18 * bodyScale, 4);
        expect(expressionSprite.y).toBeCloseTo(341.5 - 514 * bodyScale, 4);
        expect(expressionSprite.scale.x).toBeCloseTo(bodyScale * 1.16, 4);
        wrapper.unmount();
    });

    it('古い画像ロードが遅れて完了しても新しいテクスチャを上書きしないこと', async () => {
        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1', name: 'テストマスコット', avatar: '🤖', profile: '',
            currentOutfitId: 'outfit-1',
            assets: {
                outfits: [{ id: 'outfit-1', name: '通常衣装', path: '/mascots/body.png?v=old', expressions: [] }],
                expressions: [], poses: []
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} }
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        let finishOldLoad!: (texture: any) => void;
        const oldTexture = { width: 100, height: 100, id: 'old' };
        const newTexture = { width: 100, height: 100, id: 'new' };
        mockAssetsLoad.mockImplementation((url: string) => {
            if (url.includes('v=old')) {
                return new Promise(resolve => { finishOldLoad = resolve; });
            }
            return Promise.resolve(newTexture);
        });

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 100));
        configStore.mascots[0].assets.outfits[0].path = '/mascots/body.png?v=new';
        await nextTick();
        await new Promise(resolve => setTimeout(resolve, 120));

        expect(mockSprites[0].texture).toBe(newTexture);
        expect(mockSprites[0].visible).toBe(true);
        finishOldLoad(oldTexture);
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(mockSprites[0].texture).toBe(newTexture);
        expect(mockAssetsUnload).toHaveBeenCalledWith(expect.stringContaining('body.png?v=old'));
        wrapper.unmount();
    });
});

describe('MascotViewer.vue - SlotRig 統合テスト', () => {
    let mock2dCtx: any;
    let quickViewer: VueWrapper | undefined;

    beforeEach(() => {
        setActivePinia(createPinia());
        mockAssetsLoad.mockReset().mockResolvedValue({ width: 100, height: 100 });
        mockAssetsBackgroundLoad.mockReset().mockResolvedValue(undefined);
        mockAssetsUnload.mockReset().mockResolvedValue(undefined);
        mockSprites.length = 0;

        window.electronAPI = {
            dragWindow: vi.fn(),
            setIgnoreMouseEvents: vi.fn(),
            toggleChat: vi.fn(),
            updateCharacterBounds: vi.fn(),
            onTimerTrigger: vi.fn().mockReturnValue(() => {}),
            getAppConfig: vi.fn().mockResolvedValue({ mascotScale: 1.0, windowMode: 'split' }),
            onApplyPreviewState: vi.fn().mockReturnValue(() => {}),
            onChatToggled: vi.fn().mockReturnValue(() => {}),
            onEmotionChanged: vi.fn().mockReturnValue(() => {}),
            onConfigUpdated: vi.fn().mockReturnValue(() => {}),
        } as any;

        mock2dCtx = {
            clearRect: vi.fn(),
            drawImage: vi.fn(),
            save: vi.fn(),
            restore: vi.fn(),
            transform: vi.fn(),
            getImageData: vi.fn().mockReturnValue({ data: new Uint8ClampedArray(4) }),
        };
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mock2dCtx);

        class MockImage {
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            naturalWidth = 4096;
            naturalHeight = 4096;
            private _src = '';
            set src(value: string) {
                this._src = value;
                queueMicrotask(() => {
                    this.onload?.();
                });
            }
            get src() {
                return this._src;
            }
        }
        vi.stubGlobal('Image', MockImage);
    });

    afterEach(() => {
        quickViewer?.unmount();
        quickViewer = undefined;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function createSampleSlotRigManifest() {
        return {
            schemaVersion: 1,
            format: 'tonarice_slot_rig_v1',
            canvas: { width: 1024, height: 1280 },
            faceRect: { x: 400, y: 160, width: 200, height: 170 },
            lipSyncDefault: { includeClose: false, frames: ['open2', 'open'] },
            emotions: {
                normal: {
                    eye_open: 'normal/eyeOpen',
                    eye_close: 'common/eyeClose',
                    mouth_close: 'common/mouthClose',
                    mouth_open2: 'normal/mouthOpen2',
                    mouth_open: 'normal/mouthOpen',
                },
                joy: {
                    eye_open: 'joy/eyeOpen',
                    eye_close: 'common/eyeClose',
                    mouth_close: 'common/mouthClose',
                    mouth_open2: 'joy/mouthOpen2',
                    mouth_open: 'joy/mouthOpen',
                },
            },
            actions: {
                idle: { baseRegion: 'base' },
                cheer: { baseRegion: 'actions/cheer/base' },
            },
            regions: {
                base: { sheet: { x: 0, y: 0, w: 600, h: 1200 }, canvasPos: { x: 200, y: 40, w: 600, h: 1200 } },
                'actions/cheer/base': { sheet: { x: 610, y: 0, w: 600, h: 1200 }, canvasPos: { x: 200, y: 40, w: 600, h: 1200 } },
                'normal/eyeOpen': { sheet: { x: 1300, y: 0, w: 150, h: 50 }, canvasPos: { x: 425, y: 200, w: 150, h: 50 } },
                'joy/eyeOpen': { sheet: { x: 1460, y: 0, w: 150, h: 50 }, canvasPos: { x: 425, y: 200, w: 150, h: 50 } },
                'common/eyeClose': { sheet: { x: 1620, y: 0, w: 150, h: 50 }, canvasPos: { x: 425, y: 200, w: 150, h: 50 } },
                'common/mouthClose': { sheet: { x: 1780, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
                'normal/mouthOpen2': { sheet: { x: 1870, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
                'normal/mouthOpen': { sheet: { x: 1960, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
                'joy/mouthOpen2': { sheet: { x: 2050, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
                'joy/mouthOpen': { sheet: { x: 2140, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
            },
            sheetImage: 'character_sheet.png',
        };
    }

    function setupQuickViewer(initialOutfit = 'rig', currentPoseId = '', attachTo?: HTMLElement) {
        mock2dCtx.getImageData.mockImplementation(() => { throw new Error('テストでは境界取得を省略'); });
        const manifest = createSampleSlotRigManifest();
        const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
            if (options?.method === 'POST' && ['/api/mascots/mascot-1', '/api/config', '/api/mascots'].includes(url)) {
                return { ok: true, json: async () => ({}) };
            }
            if (url.endsWith('/slot_rig.json')) {
                return { ok: true, json: async () => ({
                    ...manifest,
                    actions: {
                        cheer: { ...manifest.actions.cheer, label: '応援' },
                        idle: { ...manifest.actions.idle, label: '待機' },
                    },
                }) };
            }
            throw new Error('未定義のテスト用 URL');
        });
        vi.stubGlobal('fetch', fetchMock);

        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'シロ',
            avatar: '🤖',
            profile: '',
            currentOutfitId: initialOutfit,
            currentPoseId,
            assets: {
                outfits: [
                    {
                        id: 'rig', name: 'リグ衣装', path: '/mascots/rig.png', expressions: [],
                        slotRig: {
                            format: 'tonarice_slot_rig_v1',
                            manifestPath: '/mascots/slot_rig.json',
                        },
                    },
                    { id: 'legacy', name: '普段着', path: '/mascots/legacy.png', expressions: [] },
                ],
                expressions: [],
                poses: [{ id: 'cheer', name: '応援ポーズ', path: '/mascots/pose.png' }],
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} },
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const syncConfig = vi.fn().mockResolvedValue(undefined);
        window.electronAPI!.updateAppConfig = syncConfig;
        const wrapper = mount(MascotViewer, { attachTo });
        quickViewer = wrapper;
        return { wrapper, configStore, fetchMock, syncConfig };
    }

    it('SlotRig_クイックバーからアクションを選択すると再ロードなしでレンダラーへ反映されること', async () => {
        const { wrapper, fetchMock } = setupQuickViewer('rig', 'cheer');
        await vi.waitFor(() => expect(wrapper.find('.mascot-quick-control-bar').exists()).toBe(true));
        await wrapper.get('[aria-label="アクション: 応援"]').trigger('click');
        const actions = wrapper.findAll('[aria-label="アクション"] button');
        expect(actions.map(action => action.text())).toEqual(['待機', '応援']);
        await actions[0].trigger('click');
        expect(wrapper.find('[aria-label="アクション: 待機"]').exists()).toBe(true);
        mock2dCtx.drawImage.mockClear();

        await wrapper.get('[aria-label="アクション: 待機"]').trigger('click');
        await wrapper.get('[aria-label="アクション"] [aria-pressed="false"]').trigger('click');

        expect(useMascotStore().currentAction).toBe('cheer');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(mock2dCtx.drawImage).toHaveBeenCalledWith(expect.anything(), 610, 0, 600, 1200, 200, 40, 600, 1200);
    });

    it('SlotRig_クイックバーからSlotRig衣装と旧来衣装を切り替えるとcurrentOutfitId更新とsaveMascotとアクションidleリセットが行われること', async () => {
        const { wrapper, configStore, fetchMock, syncConfig } = setupQuickViewer();
        const mascot = configStore.mascots[0];
        await vi.waitFor(() => expect(wrapper.find('[aria-label="衣装: リグ衣装"]').exists()).toBe(true));
        useMascotStore().setAction('cheer');
        await wrapper.get('[aria-label="衣装: リグ衣装"]').trigger('click');
        await wrapper.get('[aria-label="衣装"] [aria-pressed="false"]').trigger('click');

        expect(mascot.currentOutfitId).toBe('legacy');
        expect(useMascotStore().currentAction).toBe('idle');
        await vi.waitFor(() => expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: 普段着"]').element.disabled).toBe(false));
        expect(wrapper.get('.mascot-visual').classes()).not.toContain('is-slot-rig');
        await wrapper.get('[aria-label="アクション: 通常立ち絵"]').trigger('click');
        await wrapper.get('[aria-label="アクション"] [aria-pressed="false"]').trigger('click');
        expect(mascot.currentPoseId).toBe('cheer');
        await vi.waitFor(() => expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: 普段着"]').element.disabled).toBe(false));
        await wrapper.get('[aria-label="衣装: 普段着"]').trigger('click');
        await wrapper.get('[aria-label="衣装"] [aria-pressed="false"]').trigger('click');

        expect(mascot.currentOutfitId).toBe('rig');
        await vi.waitFor(() => expect(wrapper.find('[aria-label="アクション: 待機"]').exists()).toBe(true));
        expect(wrapper.get('.mascot-visual').classes()).toContain('is-slot-rig');
        const savedMascots = fetchMock.mock.calls
            .filter(([url]) => url === '/api/mascots/mascot-1')
            .map(([, options]) => JSON.parse(String(options?.body)));
        expect(savedMascots.map(mascot => mascot.currentOutfitId)).toEqual(['legacy', 'legacy', 'rig']);
        expect(savedMascots[1].currentPoseId).toBe('cheer');
        expect(syncConfig).toHaveBeenCalledTimes(3);
    });

    it('SlotRig_クイックバー上にマウスカーソルがある場合はElectronマウス透過を解除すること', async () => {
        const originalHash = window.location.hash;
        window.location.hash = '#mascot';
        try {
            const { wrapper, configStore } = setupQuickViewer('rig', '', document.body);
            await vi.waitFor(() => expect(wrapper.find('.quick-trigger').exists()).toBe(true));
            await wrapper.get('.mascot-background').trigger('mousemove');
            expect(window.electronAPI!.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
            await wrapper.get('.quick-trigger').trigger('mousemove');
            expect(window.electronAPI!.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);

            configStore.windowMode = 'integrated';
            await nextTick();
            expect(wrapper.find('.mascot-wrapper.is-integrated > .mascot-quick-control-bar').exists()).toBe(true);
            configStore.windowMode = 'compact';
            await nextTick();
            expect(wrapper.find('.mascot-quick-control-bar').exists()).toBe(false);
        } finally {
            window.location.hash = originalHash;
        }
    });

    it('loadSlotRig_切替前の旧来画像ロードが遅れてもスプライトを再表示しないこと', async () => {
        let finishOldLoad!: (texture: { width: number; height: number }) => void;
        mockAssetsLoad.mockImplementation(() => new Promise(resolve => { finishOldLoad = resolve; }));
        const { wrapper, configStore } = setupQuickViewer('legacy');
        await vi.waitFor(() => expect(mockAssetsLoad).toHaveBeenCalled());
        configStore.mascots[0].currentOutfitId = 'rig';
        await vi.waitFor(() => expect(wrapper.get('.mascot-visual').classes()).toContain('is-slot-rig'));

        finishOldLoad({ width: 100, height: 100 });
        await flushPromises();

        expect(mockSprites[0].visible).toBe(false);
        expect(mockSprites[1].visible).toBe(false);
    });

    it('loadSlotRig_旧来衣装に切り替えた後に旧マニフェストが届いてもSlotRigを再表示しないこと', async () => {
        const { wrapper, configStore, fetchMock } = setupQuickViewer();
        const respond = fetchMock.getMockImplementation()!;
        let finishManifest!: () => void;
        const pendingManifest = new Promise<void>(resolve => { finishManifest = resolve; });
        fetchMock.mockImplementationOnce(async (url, options) => {
            await pendingManifest;
            return respond(url, options);
        });

        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
        configStore.mascots[0].currentOutfitId = 'legacy';
        await vi.waitFor(() => expect(mockSprites[0].visible).toBe(true));
        mock2dCtx.drawImage.mockClear();
        finishManifest();
        await flushPromises();

        expect(wrapper.get('.mascot-visual').classes()).not.toContain('is-slot-rig');
        expect(mock2dCtx.drawImage).not.toHaveBeenCalled();
        expect(mockSprites[0].visible).toBe(true);
    });

    it('loadSlotRig_起動直後の旧衣装リクエストが保留中でも別衣装への切替完了でisReadyとなりクイックバーが表示されること', async () => {
        const { wrapper, configStore, fetchMock } = setupQuickViewer();
        const respond = fetchMock.getMockImplementation()!;
        let finishManifest!: () => void;
        const pendingManifest = new Promise<void>(resolve => { finishManifest = resolve; });
        fetchMock.mockImplementationOnce(async (url, options) => {
            await pendingManifest;
            return respond(url, options);
        });

        const mascot = configStore.mascots[0];
        const rigOutfit = mascot.assets.outfits[0];
        mascot.assets.outfits.push({
            ...rigOutfit,
            id: 'next-rig',
            name: '別のリグ衣装',
            slotRig: { ...rigOutfit.slotRig!, manifestPath: '/mascots/next/slot_rig.json' },
        });

        try {
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
            expect(wrapper.find('.mascot-quick-control-bar').exists()).toBe(false);
            mascot.currentOutfitId = 'next-rig';
            await vi.waitFor(() => {
                expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: 別のリグ衣装"]').element.disabled).toBe(false);
                expect(wrapper.find('.mascot-loading-overlay').exists()).toBe(false);
            });
            expect(fetchMock).toHaveBeenCalledTimes(2);
        } finally {
            finishManifest();
            await flushPromises();
        }
    });

    it('onConfigUpdated_旧衣装の取得が保留中でもトランジション完了時に最新衣装のローディングを解除すること', async () => {
        const { wrapper, configStore, fetchMock } = setupQuickViewer();
        const respond = fetchMock.getMockImplementation()!;
        let finishOldManifest!: () => void;
        const oldManifest = new Promise<void>(resolve => { finishOldManifest = resolve; });
        fetchMock.mockImplementationOnce(async (url, options) => {
            await oldManifest;
            return respond(url, options);
        });

        const mascot = configStore.mascots[0];
        const rigOutfit = mascot.assets.outfits[0];
        mascot.assets.outfits.push({
            ...rigOutfit,
            id: 'next-rig',
            name: '別のリグ衣装',
            slotRig: { ...rigOutfit.slotRig!, manifestPath: '/mascots/next/slot_rig.json' },
        });

        try {
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
            const onConfigUpdated = vi.mocked(window.electronAPI!.onConfigUpdated).mock.calls[0][0];
            onConfigUpdated({ activeMascotId: mascot.id, mascots: [{ ...mascot, currentOutfitId: 'next-rig' }] });
            await vi.waitFor(() => expect(wrapper.get('.mascot-visual').classes()).toContain('is-slot-rig'));
            expect(wrapper.find('.mascot-loading-overlay').exists()).toBe(true);
            await vi.waitFor(() => {
                expect(wrapper.find('.mascot-loading-overlay').exists()).toBe(false);
                expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: 別のリグ衣装"]').element.disabled).toBe(false);
            });
            expect(fetchMock).toHaveBeenCalledTimes(2);
        } finally {
            finishOldManifest();
            await flushPromises();
        }
    });

    it('loadSlotRig_フォールバック開始後に新しい旧来ロードが始まった場合は旧フォールバック完了でisAssetsLoadingを解除しないこと', async () => {
        const { wrapper, configStore, fetchMock } = setupQuickViewer('legacy');
        const outfitButton = () => wrapper.get<HTMLButtonElement>('[aria-label="衣装: リグ衣装"]').element;
        await vi.waitFor(() => expect(wrapper.find('.mascot-loading-overlay').exists()).toBe(false));

        fetchMock.mockRejectedValueOnce(new Error('リグの取得に失敗'));
        const texture = { width: 100, height: 100 };
        let finishFallback!: (value: typeof texture) => void;
        let finishPose!: (value: typeof texture) => void;
        const fallbackLoad = new Promise<typeof texture>(resolve => { finishFallback = resolve; });
        const poseLoad = new Promise<typeof texture>(resolve => { finishPose = resolve; });
        mockAssetsLoad.mockClear().mockImplementation((url: string) => {
            if (url.includes('/mascots/rig.png')) return fallbackLoad;
            if (url.includes('/mascots/pose.png')) return poseLoad;
            return Promise.resolve(texture);
        });

        try {
            const mascot = configStore.mascots[0];
            mascot.currentOutfitId = 'rig';
            await vi.waitFor(() => expect(mockAssetsLoad).toHaveBeenCalledWith(expect.stringContaining('/mascots/rig.png')));
            mascot.currentPoseId = 'cheer';
            await vi.waitFor(() => expect(mockAssetsLoad).toHaveBeenCalledWith(expect.stringContaining('/mascots/pose.png')));

            finishFallback(texture);
            await flushPromises();
            expect(wrapper.find('.mascot-loading-overlay').exists()).toBe(true);
            expect(outfitButton().disabled).toBe(true);

            finishPose(texture);
            await flushPromises();
            expect(wrapper.find('.mascot-loading-overlay').exists()).toBe(false);
            expect(outfitButton().disabled).toBe(false);
        } finally {
            finishFallback(texture);
            finishPose(texture);
            await flushPromises();
        }
    });

    it('handleSelectOutfit_saveMascotが失敗した場合は元の衣装へロールバックされ再選択で再試行できること', async () => {
        const { wrapper, configStore, syncConfig } = setupQuickViewer();
        const saveMascot = vi.spyOn(configStore, 'saveMascot').mockResolvedValueOnce(false);
        const selectLegacyOutfit = async () => {
            await wrapper.get('[aria-label="衣装: リグ衣装"]').trigger('click');
            await wrapper.get('[aria-label="衣装"] [aria-pressed="false"]').trigger('click');
        };

        await vi.waitFor(() => {
            expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: リグ衣装"]').element.disabled).toBe(false);
        });
        useMascotStore().setAction('cheer');
        await selectLegacyOutfit();
        await vi.waitFor(() => {
            expect(saveMascot).toHaveBeenCalledOnce();
            expect(configStore.mascots[0].currentOutfitId).toBe('rig');
            expect(useMascotStore().currentAction).toBe('cheer');
            expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: リグ衣装"]').element.disabled).toBe(false);
        });
        expect(syncConfig).not.toHaveBeenCalled();

        await selectLegacyOutfit();
        await vi.waitFor(() => expect(syncConfig).toHaveBeenCalledOnce());
        expect(saveMascot).toHaveBeenCalledTimes(2);
        expect(configStore.mascots[0].currentOutfitId).toBe('legacy');
        expect(useMascotStore().currentAction).toBe('idle');
    });

    it('handleSelectOutfit_保存失敗時に別マスコットへ切り替わっていた場合は切替先のアクションを上書きしないこと', async () => {
        const { wrapper, configStore } = setupQuickViewer();
        const mascotStore = useMascotStore();
        const originalMascot = configStore.mascots[0];
        configStore.mascots.push({ ...originalMascot, id: 'mascot-2' });
        let finishSave!: (saved: boolean) => void;
        const pendingSave = new Promise<boolean>(resolve => {
            finishSave = resolve;
        });
        const saveMascot = vi.spyOn(configStore, 'saveMascot').mockReturnValueOnce(pendingSave);

        await vi.waitFor(() => {
            expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: リグ衣装"]').element.disabled).toBe(false);
        });
        mascotStore.setAction('cheer');
        await wrapper.get('[aria-label="衣装: リグ衣装"]').trigger('click');
        await wrapper.get('[aria-label="衣装"] [aria-pressed="false"]').trigger('click');
        expect(saveMascot).toHaveBeenCalledOnce();
        expect(originalMascot.currentOutfitId).toBe('legacy');

        configStore.activeMascotId = 'mascot-2';
        await flushPromises();
        mascotStore.setAction('idle');
        finishSave(false);
        await flushPromises();

        expect(originalMascot.currentOutfitId).toBe('rig');
        expect(mascotStore.currentAction).toBe('idle');
    });

    it('saveQuickSelection_saveMascot成功後にElectron同期が失敗しても選択状態が維持されること', async () => {
        const { wrapper, configStore, fetchMock, syncConfig } = setupQuickViewer();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        syncConfig.mockRejectedValueOnce(new Error('テスト用の同期エラー'));

        await vi.waitFor(() => {
            expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: リグ衣装"]').element.disabled).toBe(false);
        });
        useMascotStore().setAction('cheer');
        await wrapper.get('[aria-label="衣装: リグ衣装"]').trigger('click');
        await wrapper.get('[aria-label="衣装"] [aria-pressed="false"]').trigger('click');
        await vi.waitFor(() => {
            expect(wrapper.get<HTMLButtonElement>('[aria-label="衣装: 普段着"]').element.disabled).toBe(false);
        });

        const savedMascot = fetchMock.mock.calls.find(([url]) => url === '/api/mascots/mascot-1');
        expect(JSON.parse(String(savedMascot?.[1]?.body)).currentOutfitId).toBe('legacy');
        expect(syncConfig).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith('[MascotViewer] Electron への設定同期に失敗しました。');
        expect(configStore.mascots[0].currentOutfitId).toBe('legacy');
        expect(useMascotStore().currentAction).toBe('idle');
    });

    it('onUnmounted_発話中にアンマウントしても口パクタイマーが残らないこと', async () => {
        const { wrapper, configStore } = setupQuickViewer('legacy');
        const mascot = configStore.mascots[0];
        mascot.defaultExpressionId = 'expr-normal';
        mascot.assets.outfits[1].expressions = [
            { id: 'expr-normal', name: '通常', path: '/mascots/parts-normal.png' },
        ];
        await vi.waitFor(() => expect(wrapper.get('.mascot-wrapper').classes()).toContain('is-ready'));

        const setTalkInterval = vi.spyOn(globalThis, 'setInterval');
        const clearTalkInterval = vi.spyOn(globalThis, 'clearInterval');
        useMascotStore().setSpeaking(true);
        await nextTick();
        expect(setTalkInterval).toHaveBeenCalledWith(expect.any(Function), 150);
        const talkTimerId = setTalkInterval.mock.results[0].value;

        wrapper.unmount();
        quickViewer = undefined;
        expect(clearTalkInterval).toHaveBeenCalledWith(talkTimerId);
    });

    it('SlotRig_衣装のslotRigが存在する場合はslot_rig.jsonとシートを読み込みSlotRigキャンバスを表示すること', async () => {
        const manifest = createSampleSlotRigManifest();
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => manifest,
        });
        vi.stubGlobal('fetch', fetchMock);

        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'シロ',
            avatar: '🤖',
            profile: '',
            currentOutfitId: 'outfit-1',
            assets: {
                outfits: [{
                    id: 'outfit-1',
                    name: '衣装_1',
                    path: '/mascots/users/u1/mascot-1/outfits/outfit-1.png',
                    slotRig: {
                        format: 'tonarice_slot_rig_v1',
                        manifestPath: '/mascots/users/u1/mascot-1/slot_rig/slot_rig.json?v=1',
                        sheetImagePath: '/mascots/users/u1/mascot-1/slot_rig/character_sheet.png?v=1',
                    },
                    expressions: [],
                }],
                expressions: [],
                poses: [],
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} },
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 60));
        await nextTick();

        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('/mascots/users/u1/mascot-1/slot_rig/slot_rig.json?v=1'),
            expect.objectContaining({ credentials: 'include' }),
        );
        expect(wrapper.find('.mascot-visual').classes()).toContain('is-slot-rig');
        expect((wrapper.find('.slot-rig-canvas').element as HTMLElement).style.display).not.toBe('none');
        expect((wrapper.find('.pixi-canvas').element as HTMLElement).style.display).toBe('none');
        expect(mock2dCtx.drawImage).toHaveBeenCalled();
        wrapper.unmount();
    });

    it('SlotRig_manifestの取得に失敗した場合は従来の2枚画像モードへフォールバックすること', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: false,
            status: 404,
            json: async () => ({}),
        });
        vi.stubGlobal('fetch', fetchMock);

        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'シロ',
            avatar: '🤖',
            profile: '',
            currentOutfitId: 'outfit-1',
            assets: {
                outfits: [{
                    id: 'outfit-1',
                    name: '衣装_1',
                    path: '/mascots/users/u1/mascot-1/outfits/outfit-1.png',
                    slotRig: {
                        format: 'tonarice_slot_rig_v1',
                        manifestPath: '/mascots/users/u1/mascot-1/slot_rig/missing.json',
                    },
                    expressions: [],
                }],
                expressions: [],
                poses: [],
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} },
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 140));
        await nextTick();

        expect(wrapper.find('.mascot-visual').classes()).not.toContain('is-slot-rig');
        expect((wrapper.find('.pixi-canvas').element as HTMLElement).style.display).not.toBe('none');
        expect(mockAssetsLoad).toHaveBeenCalledWith(expect.stringContaining('/outfits/outfit-1.png'));
        wrapper.unmount();
    });

    it('SlotRig_感情とアクションの変更が再ロードなしでレンダラーへ反映されること', async () => {
        const manifest = createSampleSlotRigManifest();
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => manifest,
        });
        vi.stubGlobal('fetch', fetchMock);

        const configStore = useConfigStore();
        const mascotStore = useMascotStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'シロ',
            avatar: '🤖',
            profile: '',
            currentOutfitId: 'outfit-1',
            assets: {
                outfits: [{
                    id: 'outfit-1',
                    name: '衣装_1',
                    path: '/mascots/users/u1/mascot-1/outfits/outfit-1.png',
                    slotRig: {
                        format: 'tonarice_slot_rig_v1',
                        manifestPath: '/mascots/users/u1/mascot-1/slot_rig/slot_rig.json?v=1',
                    },
                    expressions: [],
                }],
                expressions: [],
                poses: [],
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} },
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 60));
        await nextTick();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        mock2dCtx.drawImage.mockClear();

        mascotStore.setEmotion('joy');
        mascotStore.setAction('cheer');
        await nextTick();

        // 再 fetch なしで再描画が実行され、cheer base (sheet.x = 610) と joy eyeOpen (sheet.x = 1460) が描かれること
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(mock2dCtx.drawImage).toHaveBeenCalledWith(expect.anything(), 610, 0, 600, 1200, 200, 40, 600, 1200);
        expect(mock2dCtx.drawImage).toHaveBeenCalledWith(expect.anything(), 1460, 0, 150, 50, 425, 200, 150, 50);
        wrapper.unmount();
    });

    it('preloadMascotAssets_存在不定のcloseやtalkサフィックスとSlotRig衣装の旧表情をプリロードしないこと', async () => {
        const manifest = createSampleSlotRigManifest();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => manifest,
        }));

        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'シロ',
            avatar: '🤖',
            profile: '',
            currentOutfitId: 'outfit-rig',
            assets: {
                outfits: [
                    {
                        id: 'outfit-rig',
                        name: '衣装_1',
                        path: '/mascots/users/u1/m1/outfits/outfit-rig.png',
                        slotRig: {
                            format: 'tonarice_slot_rig_v1',
                            manifestPath: '/mascots/users/u1/m1/slot_rig/slot_rig.json?v=1',
                        },
                        expressions: [
                            { id: 'expr-rig', name: '賛同', path: '/mascots/users/u1/m1/expressions/rig_expr.png' },
                        ],
                    },
                    {
                        id: 'outfit-legacy',
                        name: '衣装_2',
                        path: '/mascots/users/u1/m1/outfits/outfit-legacy.png',
                        expressions: [
                            { id: 'expr-legacy', name: '通常', path: '/mascots/users/u1/m1/expressions/legacy_normal.png' },
                        ],
                    },
                ],
                expressions: [],
                poses: [],
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} },
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 60));
        await nextTick();

        expect(mockAssetsBackgroundLoad).toHaveBeenCalled();
        const preloadedUrls = mockAssetsBackgroundLoad.mock.calls.flatMap((call) => call[0] as string[]);
        expect(preloadedUrls.some((url) => url.includes('outfit-rig.png'))).toBe(true);
        expect(preloadedUrls.some((url) => url.includes('outfit-legacy.png'))).toBe(true);
        expect(preloadedUrls.some((url) => url.includes('legacy_normal.png'))).toBe(true);
        expect(preloadedUrls.some((url) => url.includes('rig_expr.png'))).toBe(false);
        expect(preloadedUrls.some((url) => url.includes('_close') || url.includes('_talk'))).toBe(false);
        wrapper.unmount();
    });

    it('preloadMascotAssets_衣装切替だけで不要な再プリロードやAssets_unloadが走らないこと', async () => {
        const manifest = createSampleSlotRigManifest();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => manifest,
        }));

        const configStore = useConfigStore();
        configStore.isLoaded = true;
        configStore.mascots = [{
            id: 'mascot-1',
            name: 'シロ',
            avatar: '🤖',
            profile: '',
            currentOutfitId: 'outfit-rig',
            assets: {
                outfits: [
                    {
                        id: 'outfit-rig',
                        name: '衣装_1',
                        path: '/mascots/users/u1/m1/outfits/outfit-rig.png',
                        slotRig: {
                            format: 'tonarice_slot_rig_v1',
                            manifestPath: '/mascots/users/u1/m1/slot_rig/slot_rig.json?v=1',
                        },
                        expressions: [],
                    },
                    {
                        id: 'outfit-legacy',
                        name: '衣装_2',
                        path: '/mascots/users/u1/m1/outfits/outfit-legacy.png',
                        expressions: [],
                    },
                ],
                expressions: [],
                poses: [],
            },
            aiConfig: { chat: { engine: '', model: '', temperature: 0.7 }, voice: {} },
        }] as any;
        configStore.activeMascotId = 'mascot-1';

        const wrapper = mount(MascotViewer);
        await new Promise(resolve => setTimeout(resolve, 60));
        await nextTick();

        expect(mockAssetsBackgroundLoad).toHaveBeenCalledTimes(1);
        mockAssetsBackgroundLoad.mockClear();

        configStore.mascots[0].currentOutfitId = 'outfit-legacy';
        await nextTick();
        await new Promise(resolve => setTimeout(resolve, 120));

        expect(mockAssetsBackgroundLoad).not.toHaveBeenCalled();
        wrapper.unmount();
    });
});
