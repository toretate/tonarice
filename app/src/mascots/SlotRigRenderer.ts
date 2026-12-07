import {
    getSlotRigLipSyncFrames,
    normalizeSlotRigFaceRect,
    resolveSlotRigAction,
    resolveSlotRigEmotion,
} from './slot-rig-resolver';
import type { SlotRigEmotionEntry, SlotRigManifest } from './slot-rig-types';

export interface SlotRigRenderState {
    emotion: string;
    actionId: string;
    isSpeaking: boolean;
    enableBreath: boolean;
}

export interface SlotRigFrameOverrides {
    eyeClosed?: boolean;
    mouthKey?: string;
}

export interface SlotRigBounds {
    top: number;
    bottom: number;
    left: number;
    right: number;
}

const DEFAULT_LOGICAL_WIDTH = 512;
const DEFAULT_LOGICAL_HEIGHT = 683;
const BLINK_DURATION_MS = 150;
const BLINK_MIN_INTERVAL_MS = 3000;
const BLINK_MAX_EXTRA_MS = 3500;
const MESH_STRIP_COUNT = 24;

/** SlotAttachmentRig を 2D キャンバスへ 24 帯メッシュ呼吸付きで描画するレンダラー。 */
export class SlotRigRenderer {
    private readonly canvas: HTMLCanvasElement;
    private readonly ctx: CanvasRenderingContext2D | null;
    private readonly logicalWidth: number;
    private readonly logicalHeight: number;
    private readonly offscreenCanvas: HTMLCanvasElement;
    private readonly offscreenCtx: CanvasRenderingContext2D | null;

    private manifest: SlotRigManifest | null = null;
    private sheetImage: CanvasImageSource | null = null;
    private sheetImages: Map<string, CanvasImageSource> = new Map();
    private onSheetNeeded: ((sheetId: string) => void) | null = null;
    private requestedSheetIds: Set<string> = new Set();
    private onSequenceComplete: ((actionId: string) => void) | null = null;
    private actionStartTimeMs: number | null = null;
    private completedOneshotActionId: string | null = null;
    private lastHeadTopY: number | null = null;
    private rafId = 0;
    private startTimeMs: number | null = null;
    private nextBlinkAtMs: number | null = null;
    private blinkEndAtMs = 0;
    private hasComposedOffscreen = false;

    private state: SlotRigRenderState = {
        emotion: 'neutral',
        actionId: 'idle',
        isSpeaking: false,
        enableBreath: true,
    };

    constructor(canvas: HTMLCanvasElement, options?: { width?: number; height?: number }) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.logicalWidth = options?.width ?? DEFAULT_LOGICAL_WIDTH;
        this.logicalHeight = options?.height ?? DEFAULT_LOGICAL_HEIGHT;

        this.offscreenCanvas = document.createElement('canvas');
        this.offscreenCanvas.width = 1024;
        this.offscreenCanvas.height = 1280;
        this.offscreenCtx = this.offscreenCanvas.getContext('2d');
        this.syncCanvasResolution();
    }

    /** マニフェストとキャラクターシート画像（単一または複数シート Map）を差し替える。 */
    setRig(
        manifest: SlotRigManifest,
        sheetImageOrMap: CanvasImageSource | Map<string, CanvasImageSource>,
    ): void {
        this.manifest = manifest;
        this.sheetImages.clear();
        this.requestedSheetIds.clear();
        if (sheetImageOrMap instanceof Map) {
            for (const [sid, img] of sheetImageOrMap.entries()) {
                this.sheetImages.set(sid, img);
            }
            this.sheetImage = this.sheetImages.get('main') ?? sheetImageOrMap.values().next().value ?? null;
        } else {
            this.sheetImage = sheetImageOrMap;
            this.sheetImages.set('main', sheetImageOrMap);
        }
        const lw = Math.max(1, Number(manifest.canvas?.width || 1024));
        const lh = Math.max(1, Number(manifest.canvas?.height || 1280));
        if (this.offscreenCanvas.width !== lw || this.offscreenCanvas.height !== lh) {
            this.offscreenCanvas.width = lw;
            this.offscreenCanvas.height = lh;
        }
        this.hasComposedOffscreen = false;
        this.actionStartTimeMs = null;
        this.completedOneshotActionId = null;
        this.lastHeadTopY = null;
    }

    /** 遅延ロードされた追加シート画像を登録する。 */
    setSheetImage(sheetId: string, image: CanvasImageSource): void {
        if (!sheetId) return;
        this.sheetImages.set(sheetId, image);
        if (sheetId === 'main') {
            this.sheetImage = image;
        }
        if (this.manifest && this.sheetImage) {
            this.renderFrame();
        }
    }

    /** 指定シート画像がロード済みか返す。 */
    hasSheetImage(sheetId: string): boolean {
        return this.sheetImages.has(sheetId);
    }

    /** 未ロードシートが必要になったときの遅延ロード通知コールバックを設定する。 */
    setOnSheetNeeded(callback: ((sheetId: string) => void) | null): void {
        this.onSheetNeeded = callback;
    }

    /** ワンショットシーケンス再生完了時の通知コールバックを設定する。 */
    setOnSequenceComplete(callback: ((actionId: string) => void) | null): void {
        this.onSequenceComplete = callback;
    }

    /** 現在描画中フレームの頭頂 Y 座標（論理キャンバス基準）を返す。 */
    getCurrentHeadTopY(): number | null {
        return this.lastHeadTopY;
    }

    /** 描画状態（感情・アクション・発話・呼吸有無）を更新する。 */
    setState(partial: Partial<SlotRigRenderState>): void {
        if (partial.emotion !== undefined) {
            this.state.emotion = partial.emotion;
        }
        if (partial.actionId !== undefined) {
            const nextActionId = partial.actionId || 'idle';
            if (nextActionId !== this.state.actionId) {
                this.actionStartTimeMs = null;
                this.completedOneshotActionId = null;
            }
            this.state.actionId = nextActionId;
        }
        if (partial.isSpeaking !== undefined) {
            this.state.isSpeaking = partial.isSpeaking;
        }
        if (partial.enableBreath !== undefined) {
            this.state.enableBreath = partial.enableBreath;
        }
        if (this.manifest && this.sheetImage) {
            this.renderFrame();
        }
    }

    /** 現在の描画状態のスナップショットを返す。 */
    getState(): Readonly<SlotRigRenderState> {
        return { ...this.state };
    }

    /** 60fps アニメーションループを開始する。 */
    start(): void {
        if (this.rafId) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (this.startTimeMs === null) {
            this.startTimeMs = now;
        }
        if (this.nextBlinkAtMs === null) {
            this.scheduleNextBlink(now);
        }
        const tick = (frameNow: number) => {
            this.renderFrame(frameNow);
            this.rafId = requestAnimationFrame(tick);
        };
        this.rafId = requestAnimationFrame(tick);
    }

    /** アニメーションループを停止する。 */
    stop(): void {
        if (this.rafId) {
            cancelAnimationFrame(this.rafId);
            this.rafId = 0;
        }
    }

    /** リソースを解放して停止する。 */
    dispose(): void {
        this.stop();
        this.manifest = null;
        this.sheetImage = null;
        this.sheetImages.clear();
        this.requestedSheetIds.clear();
        this.onSheetNeeded = null;
        this.onSequenceComplete = null;
        this.hasComposedOffscreen = false;
        this.lastHeadTopY = null;
        if (this.ctx) {
            this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        }
    }

    /** 1 フレーム分をオフスクリーン合成し、24 帯スライスでメインキャンバスへ描画する。 */
    renderFrame(nowMs?: number, overrides?: SlotRigFrameOverrides): void {
        const ctx = this.ctx;
        const octx = this.offscreenCtx;
        if (!ctx || !octx || !this.manifest || !this.sheetImage) return;

        this.syncCanvasResolution();

        const now = nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
        if (this.startTimeMs === null) {
            this.startTimeMs = now;
        }
        const sec = Math.max(0, (now - this.startTimeMs) / 1000);

        const lw = Math.max(1, Number(this.manifest.canvas?.width || 1024));
        const lh = Math.max(1, Number(this.manifest.canvas?.height || 1280));
        if (this.offscreenCanvas.width !== lw || this.offscreenCanvas.height !== lh) {
            this.offscreenCanvas.width = lw;
            this.offscreenCanvas.height = lh;
        }

        const eyeClosed = overrides?.eyeClosed !== undefined
            ? overrides.eyeClosed
            : this.resolveBlinkClosed(now);
        const mouthKey = overrides?.mouthKey !== undefined
            ? overrides.mouthKey
            : this.resolveMouthKey(sec);

        const { actionId, action } = resolveSlotRigAction(this.manifest, this.state.actionId);
        const { emotion } = resolveSlotRigEmotion(this.manifest, action, this.state.emotion);

        if (this.actionStartTimeMs === null) {
            this.actionStartTimeMs = now;
        }
        const actionSec = Math.max(0, (now - this.actionStartTimeMs) / 1000);

        // 動的シーケンスアクション（kind === 'sequence'）の描画分岐
        const seq = action.kind === 'sequence' ? action.sequence : undefined;
        if (seq && Array.isArray(seq.frames) && seq.frames.length > 0) {
            const seqSheetId = seq.sheetId || actionId;
            const seqSheet = this.sheetImages.get(seqSheetId);
            if (!seqSheet) {
                this.notifySheetNeededOnce(seqSheetId);
                // 遅延ロード中は直前のオフスクリーン合成（または待機ポーズ）を維持しチラつきを防ぐ
                if (!this.hasComposedOffscreen) {
                    this.composeStaticFrame(octx, lw, lh, 'base', emotion, eyeClosed, mouthKey);
                    this.hasComposedOffscreen = true;
                }
            } else {
                const total = seq.frames.length;
                const fps = Math.max(1, Number(seq.fps) || 10);
                const rawIdx = Math.floor(actionSec * fps);
                let frameIdx = 0;
                if (seq.loop === 'oneshot') {
                    frameIdx = Math.min(total - 1, rawIdx);
                    if (rawIdx >= total && this.completedOneshotActionId !== actionId) {
                        this.completedOneshotActionId = actionId;
                        this.onSequenceComplete?.(actionId);
                    }
                } else if (seq.loop === 'pingpong' && total > 1) {
                    const span = (total - 1) * 2;
                    const pos = rawIdx % span;
                    frameIdx = pos < total ? pos : span - pos;
                } else {
                    frameIdx = rawIdx % total;
                }

                const frame = seq.frames[frameIdx];
                if (frame?.sheet && frame?.canvasPos) {
                    octx.clearRect(0, 0, lw, lh);
                    octx.drawImage(
                        seqSheet,
                        frame.sheet.x,
                        frame.sheet.y,
                        frame.sheet.w,
                        frame.sheet.h,
                        frame.canvasPos.x,
                        frame.canvasPos.y,
                        frame.canvasPos.w,
                        frame.canvasPos.h,
                    );
                    this.lastHeadTopY = typeof frame.headTopY === 'number' ? frame.headTopY : frame.canvasPos.y;
                    this.hasComposedOffscreen = true;
                }
            }
        } else {
            const baseRegionName = action.baseRegion || 'base';
            const baseSheetId = this.manifest.regions?.[baseRegionName]?.sheetId || 'main';
            if (!this.sheetImages.has(baseSheetId)) {
                this.notifySheetNeededOnce(baseSheetId);
                if (!this.hasComposedOffscreen) {
                    this.composeStaticFrame(octx, lw, lh, 'base', emotion, eyeClosed, mouthKey);
                    this.hasComposedOffscreen = true;
                }
            } else {
                this.composeStaticFrame(
                    octx,
                    lw,
                    lh,
                    baseRegionName,
                    emotion,
                    eyeClosed,
                    mouthKey,
                    action.faceRect,
                    action.faceTransform,
                );
                const basePos = this.manifest.regions?.[baseRegionName]?.canvasPos;
                this.lastHeadTopY = basePos ? basePos.y : null;
                this.hasComposedOffscreen = true;
            }
        }

        const cw = this.canvas.width || this.logicalWidth;
        const ch = this.canvas.height || this.logicalHeight;
        ctx.clearRect(0, 0, cw, ch);

        const fitScale = Math.min(cw / lw, ch / lh);
        const drawW = lw * fitScale;
        const drawH = lh * fitScale;
        const ox = (cw - drawW) / 2;
        const oy = (ch - drawH) / 2;

        const motion = action.motion || {};
        const freq = Number(motion.freq ?? (actionId === 'idle' ? 0.9 : 1.35));
        const swayAmp = this.state.enableBreath ? Number(motion.swayAmp ?? (actionId === 'idle' ? 0.65 : 1.15)) : 0;
        const hopAmp = this.state.enableBreath ? Number(motion.hopAmp ?? 0) : 0;
        const breathAmp = this.state.enableBreath ? Number(motion.breathAmp ?? 1.0) : 0;
        const stripH = lh / MESH_STRIP_COUNT;

        for (let i = 0; i < MESH_STRIP_COUNT; i++) {
            const sy = i * stripH;
            const sh = Math.min(lh - sy, stripH + 1);
            const t = i / (MESH_STRIP_COUNT - 1);
            const flex = Math.max(0, 1.0 - t);
            const dx = Math.sin(sec * Math.PI * freq) * swayAmp * (flex ** 1.35);
            const dy = (
                -Math.abs(Math.sin(sec * Math.PI * freq * 1.1)) * hopAmp
                - Math.sin(sec * 2.1) * 1.4 * breathAmp
            ) * flex;

            ctx.drawImage(
                this.offscreenCanvas,
                0,
                sy,
                lw,
                sh,
                ox + dx * fitScale,
                oy + (sy + dy) * fitScale,
                lw * fitScale,
                sh * fitScale,
            );
        }
    }

    /** 現在の合成キャラクターの非透過バウンディングボックスを 512x683 コンテナ座標で返す。 */
    computeCharacterBounds(): SlotRigBounds | null {
        if (!this.offscreenCtx || !this.hasComposedOffscreen) return null;

        const lw = this.offscreenCanvas.width;
        const lh = this.offscreenCanvas.height;
        let data: Uint8ClampedArray;
        try {
            data = this.offscreenCtx.getImageData(0, 0, lw, lh).data;
        } catch {
            return null;
        }

        let minX = lw;
        let maxX = -1;
        let minY = lh;
        let maxY = -1;

        for (let y = 0; y < lh; y++) {
            const rowOffset = y * lw * 4;
            for (let x = 0; x < lw; x++) {
                if (data[rowOffset + x * 4 + 3] > 0) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }

        if (maxX < minX || maxY < minY) return null;

        const imgAspect = lw / lh;
        const containerAspect = this.logicalWidth / this.logicalHeight;
        let drawW = this.logicalWidth;
        let drawH = this.logicalHeight;
        let drawLeft = 0;
        let drawTop = 0;
        if (imgAspect > containerAspect) {
            drawH = this.logicalWidth / imgAspect;
            drawTop = (this.logicalHeight - drawH) / 2;
        } else {
            drawW = this.logicalHeight * imgAspect;
            drawLeft = (this.logicalWidth - drawW) / 2;
        }

        return {
            top: drawTop + (minY / lh) * drawH,
            bottom: drawTop + (maxY / lh) * drawH,
            left: drawLeft + (minX / lw) * drawW,
            right: drawLeft + (maxX / lw) * drawW,
        };
    }

    private syncCanvasResolution(): void {
        const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
        const targetW = Math.round(this.logicalWidth * dpr);
        const targetH = Math.round(this.logicalHeight * dpr);
        if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
            this.canvas.width = targetW;
            this.canvas.height = targetH;
        }
    }

    private scheduleNextBlink(nowMs: number): void {
        this.nextBlinkAtMs = nowMs + BLINK_MIN_INTERVAL_MS + Math.random() * BLINK_MAX_EXTRA_MS;
        this.blinkEndAtMs = this.nextBlinkAtMs + BLINK_DURATION_MS;
    }

    private resolveBlinkClosed(nowMs: number): boolean {
        if (this.nextBlinkAtMs === null) {
            this.scheduleNextBlink(nowMs);
            return false;
        }
        if (nowMs >= this.blinkEndAtMs) {
            this.scheduleNextBlink(nowMs);
            return false;
        }
        return nowMs >= this.nextBlinkAtMs;
    }

    private resolveMouthKey(sec: number): string {
        if (!this.state.isSpeaking || !this.manifest) {
            return 'mouth_close';
        }
        const frames = getSlotRigLipSyncFrames(this.manifest);
        const idx = Math.floor(sec * 6.5) % frames.length;
        return frames[idx] || 'mouth_open';
    }

    private notifySheetNeededOnce(sheetId: string): void {
        if (!sheetId || this.requestedSheetIds.has(sheetId)) return;
        this.requestedSheetIds.add(sheetId);
        this.onSheetNeeded?.(sheetId);
    }

    private composeStaticFrame(
        octx: CanvasRenderingContext2D,
        lw: number,
        lh: number,
        baseRegionName: string,
        emotion: SlotRigEmotionEntry,
        eyeClosed: boolean,
        mouthKey: string,
        actionFaceRect?: SlotRigManifest['faceRect'],
        faceTransform?: { x?: number; y?: number; scale?: number; rotation?: number },
    ): void {
        if (!this.manifest) return;
        octx.clearRect(0, 0, lw, lh);
        this.drawRegionToOffscreen(octx, baseRegionName);

        const face = normalizeSlotRigFaceRect(actionFaceRect ?? this.manifest.faceRect);
        const { x = 0, y = 0, scale: faceScale = 1, rotation: faceRotation = 0 } = faceTransform || {};
        const offsetX = Number.isFinite(x) ? x : 0;
        const offsetY = Number.isFinite(y) ? y : 0;
        const factor = face && Number.isFinite(faceScale) && faceScale > 0 ? faceScale : 1;
        const rotationDeg = face && Number.isFinite(faceRotation) ? faceRotation : 0;
        const centerX = face ? face.x + face.width / 2 : 0;
        const centerY = face ? face.y + face.height / 2 : 0;

        if (offsetX || offsetY || factor !== 1 || rotationDeg !== 0) {
            const rad = (rotationDeg * Math.PI) / 180;
            const cos = rotationDeg === 0 ? 1 : Math.cos(rad);
            const sin = rotationDeg === 0 ? 0 : Math.sin(rad);
            const a = factor * cos;
            const b = factor * sin;
            const c = rotationDeg === 0 ? 0 : -factor * sin;
            const d = factor * cos;
            const e = offsetX + centerX - (a * centerX + c * centerY);
            const f = offsetY + centerY - (b * centerX + d * centerY);
            octx.save();
            octx.transform(a, b, c, d, e, f);
            this.drawFace(octx, emotion, eyeClosed, mouthKey);
            octx.restore();
        } else {
            this.drawFace(octx, emotion, eyeClosed, mouthKey);
        }
    }

    private drawFace(
        octx: CanvasRenderingContext2D,
        emotion: SlotRigEmotionEntry,
        eyeClosed: boolean,
        mouthKey: string,
    ): void {
        this.drawRegionToOffscreen(octx, emotion.face_tint);
        const eyeRegion = (eyeClosed ? emotion.eye_close : emotion.eye_open) || emotion.eye_open;
        this.drawRegionToOffscreen(octx, eyeRegion);
        const mouthRegion = emotion[mouthKey] || emotion.mouth_open || emotion.mouth_close;
        this.drawRegionToOffscreen(octx, mouthRegion);
    }

    private drawRegionToOffscreen(octx: CanvasRenderingContext2D, regionName?: string): void {
        if (!regionName || !this.manifest) return;
        const reg = this.manifest.regions?.[regionName];
        if (!reg?.sheet || !reg?.canvasPos) return;
        const { sheet: s, canvasPos: c } = reg;
        if (s.w <= 0 || s.h <= 0 || c.w <= 0 || c.h <= 0) return;
        const sheetId = reg.sheetId || 'main';
        const img = this.sheetImages.get(sheetId) ?? (sheetId === 'main' ? this.sheetImage : null);
        if (!img) {
            this.notifySheetNeededOnce(sheetId);
            return;
        }
        octx.drawImage(img, s.x, s.y, s.w, s.h, c.x, c.y, c.w, c.h);
    }
}
