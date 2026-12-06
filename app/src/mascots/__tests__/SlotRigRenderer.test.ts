// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SlotRigRenderer } from '../SlotRigRenderer';
import type { SlotRigManifest } from '../slot-rig-types';

interface MockCanvasContext {
    clearRect: ReturnType<typeof vi.fn>;
    drawImage: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    transform: ReturnType<typeof vi.fn>;
    getImageData: ReturnType<typeof vi.fn>;
}

function createMockContext(): MockCanvasContext {
    return {
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        transform: vi.fn(),
        getImageData: vi.fn().mockReturnValue({ data: new Uint8ClampedArray(1024 * 1280 * 4) }),
    };
}

function createSampleManifest(): SlotRigManifest {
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
                face_tint: 'normal/faceTint',
            },
        },
        actions: {
            idle: {
                baseRegion: 'base',
                motion: { swayAmp: 0.65, hopAmp: 0, freq: 1, breathAmp: 1 },
            },
            cheer: {
                baseRegion: 'actions/cheer/base',
                faceTransform: { x: 10, y: -12, scale: 1.1, rotation: 15 },
                motion: { swayAmp: 1.2, hopAmp: 4, freq: 1.35, breathAmp: 1 },
            },
        },
        regions: {
            base: { sheet: { x: 0, y: 0, w: 600, h: 1200 }, canvasPos: { x: 200, y: 40, w: 600, h: 1200 } },
            'actions/cheer/base': { sheet: { x: 610, y: 0, w: 620, h: 1220 }, canvasPos: { x: 190, y: 30, w: 620, h: 1220 } },
            'normal/faceTint': { sheet: { x: 1300, y: 0, w: 180, h: 160 }, canvasPos: { x: 410, y: 165, w: 180, h: 160 } },
            'normal/eyeOpen': { sheet: { x: 1500, y: 0, w: 150, h: 50 }, canvasPos: { x: 425, y: 200, w: 150, h: 50 } },
            'common/eyeClose': { sheet: { x: 1700, y: 0, w: 150, h: 50 }, canvasPos: { x: 425, y: 200, w: 150, h: 50 } },
            'common/mouthClose': { sheet: { x: 1900, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
            'normal/mouthOpen2': { sheet: { x: 2000, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
            'normal/mouthOpen': { sheet: { x: 2100, y: 0, w: 80, h: 40 }, canvasPos: { x: 460, y: 280, w: 80, h: 40 } },
        },
    };
}

describe('SlotRigRenderer.ts', () => {
    let mainCtx: MockCanvasContext;
    let offscreenCtx: MockCanvasContext;
    let renderer: SlotRigRenderer;

    beforeEach(() => {
        vi.spyOn(performance, 'now').mockReturnValue(1000);
        mainCtx = createMockContext();
        offscreenCtx = createMockContext();
        const originalCreateElement = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
            const el = originalCreateElement(tagName);
            if (tagName.toLowerCase() === 'canvas') {
                (el as HTMLCanvasElement).getContext = vi.fn().mockReturnValue(offscreenCtx) as any;
            }
            return el;
        }) as typeof document.createElement);

        const canvas = originalCreateElement('canvas');
        canvas.getContext = vi.fn().mockReturnValue(mainCtx) as any;
        renderer = new SlotRigRenderer(canvas);
        renderer.setRig(createSampleManifest(), {} as HTMLImageElement);
    });

    afterEach(() => {
        renderer.dispose();
        vi.restoreAllMocks();
    });

    it('renderFrame_faceTransformの回転とオフセットを適用し目と口と24帯スライスを描画すること', () => {
        renderer.setState({ actionId: 'cheer', emotion: 'normal', isSpeaking: false, enableBreath: true });
        mainCtx.drawImage.mockClear();
        offscreenCtx.drawImage.mockClear();
        offscreenCtx.transform.mockClear();

        renderer.renderFrame(1000, { eyeClosed: false, mouthKey: 'mouth_close' });

        expect(offscreenCtx.transform).toHaveBeenCalledTimes(1);
        const [a, b] = offscreenCtx.transform.mock.calls[0];
        const rad = (15 * Math.PI) / 180;
        expect(a).toBeCloseTo(1.1 * Math.cos(rad), 5);
        expect(b).toBeCloseTo(1.1 * Math.sin(rad), 5);

        // base + face_tint + eye_open + mouth_close の4パーツがオフスクリーンに描画されること
        expect(offscreenCtx.drawImage).toHaveBeenCalledTimes(4);
        expect(offscreenCtx.drawImage).toHaveBeenNthCalledWith(1, expect.anything(), 610, 0, 620, 1220, 190, 30, 620, 1220);
        // メインキャンバスへ24帯メッシュで描画されること
        expect(mainCtx.drawImage).toHaveBeenCalledTimes(24);
    });

    it('renderFrame_発話中と非発話中で口パクパーツが切り替わること', () => {
        // 非発話時は mouth_close (sheet.x = 1900)
        renderer.setState({ actionId: 'idle', isSpeaking: false });
        offscreenCtx.drawImage.mockClear();
        renderer.renderFrame(1000, { eyeClosed: false });
        expect(offscreenCtx.drawImage).toHaveBeenLastCalledWith(
            expect.anything(), 1900, 0, 80, 40, 460, 280, 80, 40,
        );

        // 発話時は open2 (2000) / open (2100) に切り替わること
        renderer.setState({ actionId: 'idle', isSpeaking: true });
        offscreenCtx.drawImage.mockClear();
        renderer.renderFrame(1000, { eyeClosed: false });
        const mouthCall1 = offscreenCtx.drawImage.mock.calls[3];
        expect(mouthCall1[1]).toBe(2000);

        offscreenCtx.drawImage.mockClear();
        renderer.renderFrame(1200, { eyeClosed: false });
        const mouthCall2 = offscreenCtx.drawImage.mock.calls[3];
        expect(mouthCall2[1]).toBe(2100);
    });

    it('renderFrame_瞬き時にeye_closeが描画されること', () => {
        renderer.setState({ actionId: 'idle', isSpeaking: false });
        offscreenCtx.drawImage.mockClear();

        renderer.renderFrame(100, { eyeClosed: true, mouthKey: 'mouth_close' });

        // 3番目が目パーツ（common/eyeClose は sheet.x = 1700）
        expect(offscreenCtx.drawImage).toHaveBeenNthCalledWith(
            3, expect.anything(), 1700, 0, 150, 50, 425, 200, 150, 50,
        );
    });
});
