<script setup lang="ts">
import { ref, onMounted, computed, onUnmounted, watch, nextTick } from 'vue';
import { MascotImageSetBuilder } from '../mascots/MascotImageSetBuilder';
import { SlotRigRenderer } from '../mascots/SlotRigRenderer';
import { resolveActiveSlotRigRef, resolveSlotRigSheetEntries, resolveSlotRigSheetPath } from '../mascots/slot-rig-resolver';
import type MascotAsset from '../mascots/mascot-asset';
import type { SlotRigManifest } from '../mascots/slot-rig-types';
import { useConfigStore } from '../store/config';
import { useMascotStore } from '../store/mascot';
import { normalizeTextForTts, stripResidualAsterisks } from '../utils/tts-normalizer';
import { resolveMascotImageUrl } from '../utils/mascot-image-url';
import { storeToRefs } from 'pinia';
import MascotQuickControlBar from './mascot/MascotQuickControlBar.vue';
import { Application, Container, Sprite, Assets, Texture } from 'pixi.js';

const pixiCanvas = ref<HTMLCanvasElement | null>(null);
const slotRigCanvas = ref<HTMLCanvasElement | null>(null);
const isSlotRigActive = ref(false);
const loadedSlotRigManifest = ref<SlotRigManifest | null>(null);
let pixiApp: Application | null = null;
let mascotContainer: Container | null = null;
let bodySprite: Sprite | null = null;
let expressionSprite: Sprite | null = null;
let slotRigRenderer: SlotRigRenderer | null = null;

// 画像かどうかの判定
const isImage = (path: string | undefined | null): boolean => {
    if (!path) return false;
    return path.startsWith('data:image/') || 
           path.startsWith('/mascots/') || 
           path.startsWith('http://') || 
           path.startsWith('https://') ||
           /\.(png|jpg|jpeg|webp|gif)$/i.test(path);
};

// アセットURLの解決
const resolveImageUrl = (path: string | undefined | null): string => {
    return resolveMascotImageUrl(path, {
        serverHost: configStore.serverHost,
        serverPort: configStore.serverPort,
        absoluteMascotUrl: true
    });
};


const isChatVisible = ref(false);
const emotionClass = ref('');
let emotionTimeoutId: NodeJS.Timeout | null = null;
let isUnmounted = false;
const isReady = ref(false); // 初期ロード完了フラグ
const isAssetsLoading = ref(false); // アセットロード中フラグ

// ---- Stores ----
const configStore = useConfigStore();
const mascotStore = useMascotStore();

const {
    activeMascot,
    mascots,
    activeMascotId,
    mascotScale,
    windowMode,
    selectedVoiceEngine,
    voicevoxSpeaker,
    voicevoxEndpoint,
    irodoriEndpoint,
    irodoriModel,
    irodoriVoice,
    irodoriLora,
    irodoriSpeed,
    irodoriCaption,
    mascotBackgroundColor,
    mascotBackgroundOpacity,
    mascotBackgroundImage,
    mascotBackgroundImageOpacity,
    mascotBackgroundImageFit,
    integratedMascotXRatio,
    integratedMascotYRatio,
    useTts
} = storeToRefs(configStore);

const {
    currentEmotion,
    currentAction,
    isSpeaking
} = storeToRefs(mascotStore);

// プレビュー用の臨時オーバーライド状態
const previewState = ref<{
    outfitId?: string;
    poseId?: string;
    expressionId?: string;
    expressionOffsetX?: number;
    expressionOffsetY?: number;
    expressionScale?: number;
    expressionRotation?: number;
} | null>(null);

let unsubscribePreview: (() => void) | null = null;
let unsubscribeConfig: (() => void) | null = null;
let unsubscribeTimer: (() => void) | null = null;

// 衣装切り替えなどのバタつきを防止するための過渡期ロックフラグ
const isTransitioning = ref(false);
let transitionTimeoutId: NodeJS.Timeout | null = null;
let activeLoadCount = 0;
let latestLoadPending = false;
let retryTransformTimeoutId: NodeJS.Timeout | null = null;
let retryTransformCount = 0;
// ロード世代カウンター: 新しいロードが開始されたら古いロードの表示復帰をスキップする
let loadGeneration = 0;
let slotRigLoadGeneration = 0;
let preloadGeneration = 0;
let activeAssetUrls = new Set<string>();
let preloadedAssetUrls = new Set<string>();

const unloadAssetIfUnused = (url: string) => {
    if (!url || activeAssetUrls.has(url) || preloadedAssetUrls.has(url)) return;
    Assets.unload(url).catch((error) => {
        console.debug('[MascotViewer] Texture unload skipped:', url, error);
    });
};

const replaceActiveAssetUrls = (nextUrls: Set<string>) => {
    const previousUrls = activeAssetUrls;
    activeAssetUrls = nextUrls;
    previousUrls.forEach(unloadAssetIfUnused);
};

const replacePreloadedAssetUrls = (nextUrls: Set<string>) => {
    const previousUrls = preloadedAssetUrls;
    preloadedAssetUrls = nextUrls;
    previousUrls.forEach(unloadAssetIfUnused);
};

const releaseAllViewerAssets = () => {
    const urls = new Set([...activeAssetUrls, ...preloadedAssetUrls]);
    activeAssetUrls.clear();
    preloadedAssetUrls.clear();
    urls.forEach((url) => {
        Assets.unload(url).catch(() => undefined);
    });
};

const triggerTransitionLock = () => {
    isAssetsLoading.value = true;
    isTransitioning.value = true;
    // ロック発動時に即座にスプライトを非表示にして、中間状態の一瞬の表示を防ぐ
    if (bodySprite) bodySprite.visible = false;
    if (expressionSprite) expressionSprite.visible = false;
    if (transitionTimeoutId) clearTimeout(transitionTimeoutId);
    transitionTimeoutId = setTimeout(() => {
        transitionTimeoutId = null;
        isTransitioning.value = false;
        if (!latestLoadPending || activeLoadCount === 0) {
            const activeRigKey = activeSlotRigKey.value?.key;
            if (isSlotRigActive.value && lastSlotRigKey === (activeRigKey || '')) {
                isAssetsLoading.value = false;
            } else if (
                currentBodyPath.value === lastBodyPath
                && currentExpressionPath.value === lastExpressionPath
                && (!activeRigKey || slotRigFallbackFailedKey === activeRigKey)
            ) {
                // ロード完了済みパスが現在の描画パスと一致している場合のみ表示を復帰する
                isAssetsLoading.value = false;
                if (bodySprite) bodySprite.visible = true;
                if (expressionSprite) expressionSprite.visible = true;
            }
            // パスが不一致の場合は、watch による再ロードが走るのを待つ
        }
    }, 450); // 最低450msはローディング画面を維持し、中途半端な描写のバタつきを防ぐ
};

const balloonText = ref('');
const balloonVisible = ref(false);
let balloonTimeoutId: NodeJS.Timeout | null = null;

// 音声再生用
import { AudioPlaylist } from '../utils/AudioPlaylist';
const playlist = new AudioPlaylist((speaking) => {
    mascotStore.setSpeaking(speaking);
});

watch(useTts, (enabled) => {
    if (!enabled) playlist.stop();
});

const getMascotRgbaBackground = computed(() => {
    const hex = mascotBackgroundColor.value || '#ffffff';
    const opacity = mascotBackgroundOpacity.value !== undefined ? mascotBackgroundOpacity.value : 0.0;
    
    let r = 255, g = 255, b = 255;
    const match = hex.match(/^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i);
    if (match) {
        r = parseInt(match[1], 16);
        g = parseInt(match[2], 16);
        b = parseInt(match[3], 16);
    } else {
        const shortMatch = hex.match(/^#?([a-f\d])([a-f\d])([a-f\d])$/i);
        if (shortMatch) {
            r = parseInt(shortMatch[1] + shortMatch[1], 16);
            g = parseInt(shortMatch[2] + shortMatch[2], 16);
            b = parseInt(shortMatch[3] + shortMatch[3], 16);
        }
    }
    return `rgba(${r}, ${g}, ${b}, ${opacity})`;
});

const mascotBackgroundStyle = computed(() => {
    const styles: Record<string, any> = {
        backgroundColor: getMascotRgbaBackground.value,
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        pointerEvents: 'none',
        zIndex: -1
    };
    if (mascotBackgroundImage.value) {
        styles.backgroundImage = `url(${resolveImageUrl(mascotBackgroundImage.value)})`;
        styles.opacity = mascotBackgroundImageOpacity.value;
        
        if (mascotBackgroundImageFit.value === 'cover') {
            styles.backgroundSize = 'cover';
            styles.backgroundPosition = 'center';
            styles.backgroundRepeat = 'no-repeat';
        } else if (mascotBackgroundImageFit.value === 'contain') {
            styles.backgroundSize = 'contain';
            styles.backgroundPosition = 'center';
            styles.backgroundRepeat = 'no-repeat';
        } else if (mascotBackgroundImageFit.value === 'fill') {
            styles.backgroundSize = '100% 100%';
            styles.backgroundPosition = 'center';
            styles.backgroundRepeat = 'no-repeat';
        } else if (mascotBackgroundImageFit.value === 'tile') {
            styles.backgroundSize = 'auto';
            styles.backgroundPosition = 'top left';
            styles.backgroundRepeat = 'repeat';
        }
    }
    return styles;
});

const activeMascotImageSet = computed(() => {
    const mascot = activeMascot.value;
    if (!mascot) return null;
    
    const assets = [
        ...(mascot.assets?.outfits || []),
        ...(activeOutfit.value?.expressions || []),
        ...(mascot.assets?.poses || [])
    ];
    
    return MascotImageSetBuilder.CreateFromAssets(mascot.name, assets);
});

// 現在選択されている服装アセット
const activeOutfit = computed(() => {
    const mascot = activeMascot.value;
    if (!mascot || !mascot.assets?.outfits) return null;
    
    // previewState がある場合はその outfitId を優先
    const outfitId = previewState?.value?.outfitId;
    if (outfitId !== undefined) {
        const found = mascot.assets.outfits.find((o: any) => o.id === outfitId);
        if (found) return found;
    }
    
    // previewState がない、または見つからない場合は現在の設定値を参照
    return mascot.assets.outfits.find((o: any) => o.id === mascot.currentOutfitId) || mascot.assets.outfits[0] || null;
});

// 現在のポーズアセット
const activePose = computed(() => {
    const mascot = activeMascot.value;
    if (!mascot || !mascot.assets?.poses) return null;
    
    // previewState がある場合はその poseId を優先（明示的な空指定も考慮）
    const targetId = (previewState.value && previewState.value.poseId !== undefined) 
        ? previewState.value.poseId 
        : mascot.currentPoseId;
        
    if (!targetId) return null;
    return mascot.assets.poses.find((p: any) => p.id === targetId) || null;
});

const availableOutfits = computed(() => (activeMascot.value?.assets?.outfits || []).map((outfit: MascotAsset) => ({
    id: outfit.id,
    name: outfit.name || outfit.id,
    hasSlotRig: Boolean(outfit.slotRig?.manifestPath && String(outfit.slotRig.manifestPath).trim()),
})));

const availableActions = computed(() => {
    if (isSlotRigActive.value) {
        const actions = loadedSlotRigManifest.value?.actions;
        if (!actions) return [];
        const entries = Object.entries(actions).map(([id, entry]) => ({ id, label: entry?.label || id }));
        const idleIndex = entries.findIndex(entry => entry.id === 'idle');
        if (idleIndex > 0) entries.unshift(...entries.splice(idleIndex, 1));
        return entries;
    }

    const poses = activeMascot.value?.assets?.poses;
    if (!poses?.length) return [];
    return [
        { id: '', label: '通常立ち絵' },
        ...poses.map((pose: MascotAsset) => ({ id: pose.id, label: pose.name || pose.id })),
    ];
});

// 保存結果が確定するまで次の選択を待ち、ロールバックの競合を防ぐ。
const isQuickSelectionSaving = ref(false);
const saveQuickSelection = async (mascotId: string): Promise<boolean> => {
    try {
        if (!(await configStore.saveMascot(mascotId))) return false;
    } catch {
        return false;
    }

    if (window.electronAPI && !window.electronAPI.isWeb) {
        try {
            await configStore.saveConfig();
        } catch {
            console.warn('[MascotViewer] Electron への設定同期に失敗しました。');
        }
    }
    return true;
};

// 明示的な待機選択を、旧来ポーズからの初期アクション復元より優先する。
const idleSelectionMascotId = ref<string | null>(null);

const handleSelectOutfit = async (outfitId: string) => {
    const mascot = activeMascot.value;
    if (!mascot || mascot.currentOutfitId === outfitId || isQuickSelectionSaving.value) return;

    const prevOutfitId = mascot.currentOutfitId;
    const prevActionId = currentAction.value;
    const prevIdleMascotId = idleSelectionMascotId.value;
    isQuickSelectionSaving.value = true;
    try {
        previewState.value = null;
        mascot.currentOutfitId = outfitId;
        idleSelectionMascotId.value = mascot.id;
        mascotStore.setAction('idle');
        if (!(await saveQuickSelection(mascot.id))) {
            mascot.currentOutfitId = prevOutfitId;
            if (activeMascot.value?.id === mascot.id) {
                idleSelectionMascotId.value = prevIdleMascotId;
                mascotStore.setAction(prevActionId);
            }
            console.warn('[MascotViewer] 衣装の選択を保存できなかったため、元の衣装に戻しました');
        }
    } finally {
        isQuickSelectionSaving.value = false;
    }
};

const handleSelectAction = async (actionId: string) => {
    if (isQuickSelectionSaving.value) return;
    const mascot = activeMascot.value;
    if (isSlotRigActive.value) {
        if (previewState.value?.poseId) {
            previewState.value = { ...previewState.value, poseId: '' };
        }
        idleSelectionMascotId.value = !actionId || actionId === 'idle' ? mascot?.id ?? null : null;
        mascotStore.setAction(actionId || 'idle');
    } else if (mascot) {
        const prevPoseId = mascot.currentPoseId;
        const prevIdleMascotId = idleSelectionMascotId.value;
        isQuickSelectionSaving.value = true;
        try {
            previewState.value = null;
            mascot.currentPoseId = actionId || '';
            idleSelectionMascotId.value = null;
            if (!(await saveQuickSelection(mascot.id))) {
                mascot.currentPoseId = prevPoseId;
                if (activeMascot.value?.id === mascot.id) {
                    idleSelectionMascotId.value = prevIdleMascotId;
                }
                console.warn('[MascotViewer] ポーズの選択を保存できなかったため、元のポーズに戻しました');
            }
        } finally {
            isQuickSelectionSaving.value = false;
        }
    }
};

// アクティブな衣装・マスコットに紐づく SlotAttachmentRig 参照
const activeSlotRigRef = computed(() => resolveActiveSlotRigRef(activeMascot.value, activeOutfit.value));

const activeSlotRigKey = computed(() => {
    const rigRef = activeSlotRigRef.value;
    if (!rigRef) return null;
    const manifestUrl = resolveImageUrl(rigRef.manifestPath);
    const sheetImageUrlHint = rigRef.sheetImagePath ? resolveImageUrl(rigRef.sheetImagePath) : '';
    return {
        manifestUrl,
        sheetImageUrlHint,
        key: `${manifestUrl}::${sheetImageUrlHint}`,
    };
});

// SlotRig 上で適用するアクションID（プレビュー > 明示アクション > currentPoseId > idle）
const effectiveSlotRigActionId = computed(() => {
    if (previewState.value?.poseId) return previewState.value.poseId;
    if (currentAction.value && currentAction.value !== 'idle') return currentAction.value;
    if (activeMascot.value?.id === idleSelectionMascotId.value) return 'idle';
    return activeMascot.value?.currentPoseId || currentAction.value || 'idle';
});

const emotionMap: Record<string, string> = {
    happy: '😊',
    sad: '😢',
    angry: '😠',
    surprised: '😲',
    neutral: '🤖'
};

// 表情アセットの動的解決（共通化）
const activeExpression = computed(() => {
    const mascot = activeMascot.value;
    if (!mascot) return null;
    
    const expressions = activeOutfit.value?.expressions || [];

    // 1. プレビュー中なら指定されたアセットを強制表示
    if (previewState.value?.expressionId) {
        const found = expressions.find((e: any) => e.id === previewState.value?.expressionId);
        if (found) return found;
    }

    // 2. 会話中の感情(currentEmotion)の正規化
    const normalized = currentEmotion.value.toLowerCase().trim();

    // 2.2 アイドル待機状態(neutral)で、マスコットに指定された標準表情(defaultExpressionId)がある場合はそれを最優先で使用
    if ((normalized === 'neutral' || normalized === '通常' || normalized === 'normal') && mascot.defaultExpressionId) {
        const foundDefault = expressions.find((expr: any) => expr.id === mascot.defaultExpressionId);
        if (foundDefault && foundDefault.path) return foundDefault;
    }

    // 2.3 MascotImageSetから感情に応じた表情を明示的に取得
    if (activeMascotImageSet.value) {
        const emotionFace = activeMascotImageSet.value.getEmotionFaceImage(normalized);
        if (emotionFace && emotionFace.path) return emotionFace;

        const emotionFull = activeMascotImageSet.value.getEmotionFullbodyImage(normalized);
        if (emotionFull && emotionFull.path) return emotionFull;
    }

    // 表情の英語名と日本語名アセットのマッピング対応表
    const emotionTranslationMap: Record<string, string[]> = {
        admiration: ['賞賛', 'admiration'],
        amusement: ['面白がり', 'amusement'],
        anger: ['怒り', 'anger'],
        annoyance: ['苛立ち', 'annoyance'],
        approval: ['賛同', 'approval'],
        caring: ['気遣い', 'caring'],
        confusion: ['混乱', 'confusion'],
        curiosity: ['好奇心', 'curiosity'],
        desire: ['欲求', 'desire'],
        disappointment: ['失望', 'disappointment'],
        disapproval: ['不賛成', 'disapproval'],
        disgust: ['嫌悪', 'disgust'],
        embarrassment: ['当惑', 'embarrassment'],
        excitement: ['興奮', 'excitement'],
        fear: ['恐れ', 'fear'],
        gratitude: ['感謝', 'gratitude'],
        grief: ['深い悲しみ', 'grief'],
        joy: ['喜び', 'joy'],
        love: ['愛情', 'love'],
        nervousness: ['緊張', 'nervousness'],
        optimism: ['楽観', 'optimism'],
        pride: ['誇り', 'pride'],
        realization: ['気づき', 'realization'],
        relief: ['安堵', 'relief'],
        remorse: ['後悔', 'remorse'],
        sadness: ['悲しみ', 'sadness'],
        surprise: ['驚き', 'surprise'],
        neutral: ['通常', 'neutral']
    };

    if (normalized) {
        const candidateNames = emotionTranslationMap[normalized] || [normalized];

        const directMatch = expressions.find((expr: any) => {
            const exprName = expr.name.toLowerCase().trim();
            return candidateNames.some(cand => 
                exprName === cand || 
                exprName.includes(cand) ||
                cand.includes(exprName)
            );
        });
        if (directMatch) return directMatch;
    }

    // 3. キーワードマッピングによる解決
    const keywords_map: Record<string, string[]> = {
        happy: ['笑顔', '喜び', '喜', 'happy', 'smile', '楽', '😆', '😊', 'joy', 'amusement', 'excitement', 'love', 'admiration', 'approval', 'gratitude', 'optimism', 'pride', 'relief', '面白がり', '興奮', '愛情', '賞賛', '賛同', '感謝', '楽観', '誇り', '安堵'],
        sad: ['悲しみ', '悲', '哀', 'sad', 'cry', '泣', '😢', '😭', 'sadness', 'grief', 'remorse', 'disappointment', 'disapproval', '深い悲しみ', '後悔', '失望', '不賛成'],
        angry: ['怒り', '怒', 'angry', '怒り', '😠', '😡', 'annoyance', 'disgust', '苛立ち', '嫌悪'],
        surprised: ['驚き', '驚', 'surprised', 'shock', '😲', '😮', 'curiosity', 'realization', 'confusion', '好奇心', '気づき', '混乱'],
        neutral: ['通常', 'normal', 'neutral', '普通', '🤖', 'caring', 'desire', 'embarrassment', 'fear', 'nervousness', '気遣い', '欲求', '当惑', '恐れ', '緊張']
    };
    
    const keywords = keywords_map[normalized] || [];
    if (keywords.length > 0) {
        const found = expressions.find((expr: any) => 
            keywords.some(kw => expr.name.includes(kw) || expr.id.toLowerCase().includes(kw) || expr.path.includes(kw))
        );
        if (found) return found;
    }
    
    if (mascot.defaultExpressionId) {
        const foundDefault = expressions.find((expr: any) => expr.id === mascot.defaultExpressionId);
        if (foundDefault && foundDefault.path) return foundDefault;
    }

    const normalKeywords = ['通常', 'normal', 'neutral', '普通', '🤖', '😊'];
    const normalExpr = expressions.find((expr: any) => 
        normalKeywords.some(kw => expr.name.includes(kw) || expr.id.toLowerCase().includes(kw))
    );
    if (normalExpr) return normalExpr;
    
    if (expressions.length > 0) {
        return expressions[0];
    }
    
    return null;
});

// 感情に連動した表情アセットの動的な解決
const activeExpressionEmoji = computed(() => {
    if (activeExpression.value) {
        return activeExpression.value.path;
    }
    const normalized = currentEmotion.value.toLowerCase();
    return emotionMap[normalized] || '🤖';
});

// 表情の表示スタイル（位置・サイズ）の計算
const activeExpressionStyle = computed(() => {
    const found = activeExpression.value;
    if (found) {
        const ox = previewState.value ? (previewState.value.expressionOffsetX ?? 0) : (found.offsetX ?? 0);
        const oy = previewState.value ? (previewState.value.expressionOffsetY ?? 0) : (found.offsetY ?? 0);
        const sc = previewState.value ? (previewState.value.expressionScale ?? 1) : (found.scale ?? 1);
        const rot = previewState.value ? (previewState.value.expressionRotation ?? 0) : (found.rotation ?? 0);

        // 表情エディタのベースサイズ（420px）とマスコットウィンドウ（512px）のスケール比率を適用して
        // 位置調整パラメータがデスクトップ上でも正確に再現されるように補正する。
        const scaleFactor = 512 / 420;
        const scaledOx = ox * scaleFactor;
        const scaledOy = oy * scaleFactor;

        return {
            transform: `translate(${scaledOx}px, ${scaledOy}px) scale(${sc}) rotate(${rot}deg)`
        };
    }
    
    return {};
});

// 既定の正面画像
const defaultFrontAvatar = computed(() => {
    return activeMascotImageSet.value?.getFrontImage() || null;
});

// 描画されるべき体の画像パスの解決
const currentBodyPath = computed(() => {
    if (activePose.value && isImage(activePose.value.path)) {
        return resolveImageUrl(activePose.value.path);
    }
    if (activeOutfit.value && isImage(activeOutfit.value.path)) {
        const bodyPath = activeExpression.value && activeOutfit.value.nofacePath
            ? activeOutfit.value.nofacePath
            : activeOutfit.value.path;
        return resolveImageUrl(bodyPath);
    }
    if (activeMascot.value) {
        if (defaultFrontAvatar.value && isImage(defaultFrontAvatar.value.path)) {
            return resolveImageUrl(defaultFrontAvatar.value.path);
        }
        if (isImage(activeMascot.value.avatar)) {
            return resolveImageUrl(activeMascot.value.avatar);
        }
    }
    return '';
});

// 描画されるべき表情の画像パスの解決
const currentExpressionPath = computed(() => {
    if (activeExpressionEmoji.value && isImage(activeExpressionEmoji.value)) {
        return resolveImageUrl(activeExpressionEmoji.value);
    }
    return '';
});

// 体（ポーズ・服装）テクスチャのロードと適用
// URLから非表示Imageを読み込んで、透過境界を計算してElectronに通知する
const updateCharacterBoundsFromUrl = (url: string, generation: number) => {
    if (!url) return;
    const img = new Image();
    img.onload = () => {
        if (generation !== loadGeneration) return;
        const bounds = getNonTransparentBounds(img);
        
        // 512x683 のコンテナ内での表示サイズを計算 (object-fit: contain)
        const containerW = 512;
        const containerH = 683;
        const imgAspect = img.naturalWidth / img.naturalHeight;
        const containerAspect = containerW / containerH;
        
        let drawW = containerW;
        let drawH = containerH;
        let drawTop = 0;
        let drawLeft = 0;
        
        if (imgAspect > containerAspect) {
            drawH = containerW / imgAspect;
            drawTop = (containerH - drawH) / 2;
        } else {
            drawW = containerH * imgAspect;
            drawLeft = (containerW - drawW) / 2;
        }
        
        const relativeTop = bounds.top / img.naturalHeight;
        const relativeBottom = bounds.bottom / img.naturalHeight;
        const relativeLeft = bounds.left / img.naturalWidth;
        const relativeRight = bounds.right / img.naturalWidth;
        
        const charTop = drawTop + relativeTop * drawH;
        const charBottom = drawTop + relativeBottom * drawH;
        const charLeft = drawLeft + relativeLeft * drawW;
        const charRight = drawLeft + relativeRight * drawW;
        
        if (
            Number.isFinite(charTop) && 
            Number.isFinite(charBottom) && 
            Number.isFinite(charLeft) && 
            Number.isFinite(charRight)
        ) {
            if (window.electronAPI && window.electronAPI.updateCharacterBounds) {
                window.electronAPI.updateCharacterBounds({
                    top: charTop,
                    bottom: charBottom,
                    left: charLeft,
                    right: charRight
                });
            }
        }
    };
    img.src = url;
};

const isBlinking = ref(false);
const isMouthOpen = ref(false);

let expressionNormalTexture: Texture | null = null;
let expressionCloseTexture: Texture | null = null;
let expressionTalkTexture: Texture | null = null;
let bodyTextureDisplayScale = 1;

const notifySlotRigBounds = () => {
    if (!slotRigRenderer || !window.electronAPI?.updateCharacterBounds) return;
    const bounds = slotRigRenderer.computeCharacterBounds();
    if (bounds) {
        window.electronAPI.updateCharacterBounds(bounds);
    }
};

const deactivateSlotRig = () => {
    loadedSlotRigManifest.value = null;
    isSlotRigActive.value = false;
    slotRigRenderer?.stop();
};

const loadSheetImage = (url: string): Promise<HTMLImageElement> => {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(`シート画像の読み込みに失敗しました: ${url}`));
        img.src = url;
    });
};

// SlotAttachmentRig (slot_rig.json + character_sheet.png) をロードして 2D キャンバス描画を開始する
const loadSlotRig = async (manifestUrl: string, sheetImageUrlHint: string, requestKey: string) => {
    if (!manifestUrl) return;

    loadGeneration++;
    const myGeneration = ++slotRigLoadGeneration;
    let didFallbackToLegacy = false;
    activeLoadCount++;
    latestLoadPending = true;
    isAssetsLoading.value = true;
    if (bodySprite) bodySprite.visible = false;
    if (expressionSprite) expressionSprite.visible = false;

    await nextTick();

    try {
        if (myGeneration !== slotRigLoadGeneration) return;
        const response = await fetch(manifestUrl, { credentials: 'include' });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const manifest = await response.json() as SlotRigManifest;
        if (myGeneration !== slotRigLoadGeneration) return;
        if (!manifest || typeof manifest.regions !== 'object' || manifest.regions === null) {
            throw new Error('slot_rig.json に regions 定義がありません');
        }

        const sheetEntries = resolveSlotRigSheetEntries(
            { manifestPath: manifestUrl, sheetImagePath: sheetImageUrlHint || undefined },
            manifest,
        );
        const resolvedSheetRelative = sheetEntries.main || resolveSlotRigSheetPath(
            { manifestPath: manifestUrl, sheetImagePath: sheetImageUrlHint || undefined },
            manifest,
        );
        const resolvedSheetUrl = resolveImageUrl(resolvedSheetRelative);
        const sheetImage = await loadSheetImage(resolvedSheetUrl);

        if (myGeneration !== slotRigLoadGeneration) return;

        if (!slotRigRenderer && slotRigCanvas.value) {
            slotRigRenderer = new SlotRigRenderer(slotRigCanvas.value);
        }

        if (slotRigRenderer) {
            const loadingExtraSheets = new Set<string>();
            const ensureExtraSheetLoaded = (sheetId: string) => {
                if (!sheetId || sheetId === 'main' || loadingExtraSheets.has(sheetId)) return;
                const rel = sheetEntries[sheetId];
                if (!rel) return;
                loadingExtraSheets.add(sheetId);
                loadSheetImage(resolveImageUrl(rel))
                    .then((img) => {
                        if (myGeneration !== slotRigLoadGeneration || !slotRigRenderer) return;
                        slotRigRenderer.setSheetImage(sheetId, img);
                        notifySlotRigBounds();
                    })
                    .catch((sheetErr) => {
                        console.warn(`[MascotViewer] 追加シート '${sheetId}' の遅延ロードに失敗しました:`, sheetErr);
                    });
            };

            slotRigRenderer.setRig(manifest, sheetImage);
            slotRigRenderer.setOnSheetNeeded(ensureExtraSheetLoaded);
            slotRigRenderer.setOnSequenceComplete(() => {
                if (myGeneration !== slotRigLoadGeneration) return;
                if (currentAction.value !== 'idle') {
                    mascotStore.setAction('idle');
                }
            });
            slotRigRenderer.setState({
                emotion: currentEmotion.value,
                actionId: effectiveSlotRigActionId.value,
                isSpeaking: isSpeaking.value,
            });
            slotRigRenderer.renderFrame();
            slotRigRenderer.start();

            // 追加シート（静止アクションページ・動的モーションシート）をバックグラウンドで遅延ロード
            for (const sid of Object.keys(sheetEntries)) {
                if (sid !== 'main') {
                    ensureExtraSheetLoaded(sid);
                }
            }
        }

        loadedSlotRigManifest.value = manifest;
        isSlotRigActive.value = true;
        slotRigFallbackFailedKey = '';
        stopBlinkLoop();
        stopTalkLoop();
        if (bodySprite) bodySprite.visible = false;
        if (expressionSprite) expressionSprite.visible = false;
        notifySlotRigBounds();
        if (myGeneration === slotRigLoadGeneration) isReady.value = true;
    } catch (err) {
        if (myGeneration !== slotRigLoadGeneration) return;
        console.warn('[MascotViewer] Failed to load SlotRig, falling back to legacy assets:', err);
        slotRigFallbackFailedKey = requestKey;
        deactivateSlotRig();
        lastBodyPath = currentBodyPath.value;
        lastExpressionPath = currentExpressionPath.value;
        didFallbackToLegacy = true;
        await loadMascotAssets(lastBodyPath, lastExpressionPath);
    } finally {
        await nextTick();
        activeLoadCount--;
        const canRevealLatest = activeLoadCount === 0
            || (!didFallbackToLegacy && myGeneration === slotRigLoadGeneration);
        if (canRevealLatest) latestLoadPending = false;
        if (canRevealLatest && !isTransitioning.value) {
            isAssetsLoading.value = false;
        }
    }
};

// 体と表情のロード処理をアトミックかつ並列に行う関数
const loadMascotAssets = async (bodyPath: string, expressionPath: string) => {
    if (!pixiApp || !bodySprite || !expressionSprite) {
        if (!isSlotRigActive.value) {
            isReady.value = true;
            latestLoadPending = false;
            if (!isTransitioning.value && activeLoadCount === 0) {
                isAssetsLoading.value = false;
            }
        }
        return;
    }

    retryTransformCount = 0;
    if (retryTransformTimeoutId) {
        clearTimeout(retryTransformTimeoutId);
        retryTransformTimeoutId = null;
    }

    // このロードの世代を記録。完了時に最新世代でなければ表示復帰をスキップする
    const myGeneration = ++loadGeneration;
    const requestedUrls = new Set<string>();

    activeLoadCount++;
    latestLoadPending = true;
    isAssetsLoading.value = true;
    bodySprite.visible = false;
    expressionSprite.visible = false;

    // Vue にロード中状態（スピナー表示とキャラクター非表示）を確実に描画させる
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 80));

    try {

    // 体画像のロードプロミス
    let bodyPromise: Promise<Texture | null> = Promise.resolve(null);
    if (bodyPath) {
        requestedUrls.add(bodyPath);
        bodyPromise = Assets.load(bodyPath).catch(err => {
            console.error('[MascotViewer] Failed to load body texture:', bodyPath, err);
            return null;
        });
    }

    // 表情画像のロードプロミス
    let normalPromise: Promise<Texture | null> = Promise.resolve(null);
    let closePromise: Promise<Texture | null> = Promise.resolve(null);
    let talkPromise: Promise<Texture | null> = Promise.resolve(null);

    if (expressionPath) {
        requestedUrls.add(expressionPath);
        normalPromise = Assets.load(expressionPath).catch(err => {
            console.error('[MascotViewer] Failed to load normal expression:', expressionPath, err);
            return null;
        });

        const closePath = getSuffixPath(expressionPath, '_close');
        requestedUrls.add(closePath);
        closePromise = Assets.load(closePath).catch(() => null); // _close は存在しない場合もあるのでエラー無視

        const talkPath = getSuffixPath(expressionPath, '_talk');
        requestedUrls.add(talkPath);
        talkPromise = Assets.load(talkPath).catch(() => null); // _talk も存在しない場合があるのでエラー無視
    }

    // すべてのアセットを並列ロード
    const [bodyTexture, normalTexture, closeTexture, talkTexture] = await Promise.all([
        bodyPromise, normalPromise, closePromise, talkPromise,
    ]);

    // 後続世代が開始済みなら、古いロード結果をスプライトへ適用しない。
    if (myGeneration !== loadGeneration) {
        requestedUrls.forEach(unloadAssetIfUnused);
        return;
    }

    // すべてのロードが完了した段階で、同時にスプライトへ適用する
    // 体画像の適用
    if (bodyPath) {
        if (bodySprite && bodyTexture) {
            bodySprite.texture = bodyTexture;
            
            // object-fit: contain の再現
            const containerW = 512;
            const containerH = 683;
            const aspect = bodyTexture.width / bodyTexture.height;
            const containerAspect = containerW / containerH;
            
            if (aspect > containerAspect) {
                bodySprite.width = containerW;
                bodySprite.height = containerW / aspect;
            } else {
                bodySprite.height = containerH;
                bodySprite.width = containerH * aspect;
            }
            bodySprite.x = containerW / 2;
            bodySprite.y = containerH / 2;
            bodySprite.anchor.set(0.5);
            bodyTextureDisplayScale = bodySprite.width / bodyTexture.width;

            // クリック透過領域の更新
            updateCharacterBoundsFromUrl(bodyPath, myGeneration);
        } else if (bodySprite) {
            bodySprite.texture = Texture.EMPTY;
            bodyTextureDisplayScale = 1;
        }
    } else if (bodySprite) {
        bodySprite.texture = Texture.EMPTY;
        bodyTextureDisplayScale = 1;
    }

    // 表情画像の適用
    if (expressionPath) {
        if (expressionSprite && normalTexture) {
            expressionNormalTexture = normalTexture;
            expressionCloseTexture = closeTexture;
            expressionTalkTexture = talkTexture;

            refreshExpressionTexture();

            if (expressionCloseTexture) {
                startBlinkLoop();
            } else {
                stopBlinkLoop();
            }
        } else if (expressionSprite) {
            expressionNormalTexture = null;
            expressionCloseTexture = null;
            expressionTalkTexture = null;
            expressionSprite.texture = Texture.EMPTY;
            stopBlinkLoop();
        }
    } else if (expressionSprite) {
        expressionNormalTexture = null;
        expressionCloseTexture = null;
        expressionTalkTexture = null;
        expressionSprite.texture = Texture.EMPTY;
        stopBlinkLoop();
    }

    replaceActiveAssetUrls(requestedUrls);
    } finally {
        await nextTick();
        activeLoadCount--;
        if (myGeneration === loadGeneration && !isSlotRigActive.value) {
            isReady.value = true;
        }
        // 最新世代の描画が確定した時点、または最後の旧ロードが終了した時点で表示を復帰する。
        // 旧ロードは世代チェックで適用されないため、最新世代が先に完了した場合に待つ必要はない。
        const canRevealLatest = myGeneration === loadGeneration || activeLoadCount === 0;
        if (canRevealLatest) latestLoadPending = false;
        if (canRevealLatest && !isTransitioning.value && !isSlotRigActive.value) {
            if (bodySprite) bodySprite.visible = true;
            if (expressionSprite) expressionSprite.visible = true;
            isAssetsLoading.value = false;
        }
    }
};

// マスコットのプリロード対象URL一覧を収集する（存在不定の _close / _talk と SlotRig 衣装の旧表情は除外）
const collectPreloadAssetUrls = (mascot: any): string[] => {
    if (!mascot || !mascot.assets) return [];

    const pathsToLoad: string[] = [];

    // outfits のパス
    if (Array.isArray(mascot.assets.outfits)) {
        for (const outfit of mascot.assets.outfits) {
            if (outfit.path && isImage(outfit.path)) {
                pathsToLoad.push(resolveImageUrl(outfit.path));
            }
            const hasOutfitRig = Boolean(outfit?.slotRig?.manifestPath && String(outfit.slotRig.manifestPath).trim());
            if (!hasOutfitRig && Array.isArray(outfit.expressions)) {
                for (const expr of outfit.expressions) {
                    if (expr.path && isImage(expr.path)) {
                        pathsToLoad.push(resolveImageUrl(expr.path));
                    }
                }
            }
        }
    }

    // expressions のパス
    if (Array.isArray(mascot.assets.expressions)) {
        for (const expr of mascot.assets.expressions) {
            if (expr.path && isImage(expr.path)) {
                pathsToLoad.push(resolveImageUrl(expr.path));
            }
        }
    }

    // poses のパス
    if (Array.isArray(mascot.assets.poses)) {
        for (const pose of mascot.assets.poses) {
            if (pose.path && isImage(pose.path)) {
                pathsToLoad.push(resolveImageUrl(pose.path));
            }
        }
    }

    return Array.from(new Set(pathsToLoad.filter(p => !!p)));
};

const preloadAssetSignature = computed(() => collectPreloadAssetUrls(activeMascot.value).join('\n'));

// マスコットのアセットを一括プリロードする関数
const preloadMascotAssets = async (mascot: any) => {
    if (!pixiApp || !mascot || !mascot.assets) return;

    const uniquePaths = collectPreloadAssetUrls(mascot);
    const myPreloadGeneration = ++preloadGeneration;

    if (uniquePaths.length > 0) {
        console.log('[MascotViewer] Preloading assets for ' + mascot.name + ':', uniquePaths.length);
        try {
            await Assets.backgroundLoad(uniquePaths);
            const nextUrls = new Set(uniquePaths);
            if (myPreloadGeneration === preloadGeneration) {
                replacePreloadedAssetUrls(nextUrls);
            } else {
                nextUrls.forEach(unloadAssetIfUnused);
            }
        } catch (err) {
            console.warn('[MascotViewer] Preloading failed:', err);
        }
    } else if (myPreloadGeneration === preloadGeneration) {
        replacePreloadedAssetUrls(new Set());
    }
};

// クエリパラメータを壊さずに _close や _talk を拡張子の直前に入れるユーティリティ
const getSuffixPath = (path: string, suffix: string): string => {
    const parts = path.split('?');
    const basePath = parts[0];
    const query = parts[1] ? `?${parts[1]}` : '';
    const lastDot = basePath.lastIndexOf('.');
    if (lastDot !== -1) {
        return basePath.slice(0, lastDot) + suffix + basePath.slice(lastDot) + query;
    }
    return basePath + suffix + query;
};

// スプライトのテクスチャを状態に応じて更新
const refreshExpressionTexture = () => {
    if (!expressionSprite) return;

    let targetTexture = expressionNormalTexture || Texture.EMPTY;

    // 優先度：まばたき中 > 口パク中
    if (isBlinking.value && expressionCloseTexture) {
        targetTexture = expressionCloseTexture;
    } else if (isSpeaking.value && isMouthOpen.value && expressionTalkTexture) {
        targetTexture = expressionTalkTexture;
    }

    expressionSprite.texture = targetTexture;
    expressionSprite.anchor.set(0.5);

    // トランスフォームの適用
    applyExpressionTransform();
};

// まばたきループの制御
let blinkTimeoutId: NodeJS.Timeout | null = null;
const startBlinkLoop = () => {
    stopBlinkLoop();
    if (!expressionCloseTexture) return;

    const nextBlinkDelay = 3000 + Math.random() * 4000; // 3〜7秒のランダム
    blinkTimeoutId = setTimeout(() => {
        isBlinking.value = true;
        refreshExpressionTexture();

        // 閉眼中のタイマーも停止できるよう同じ ID で管理する。
        blinkTimeoutId = setTimeout(() => {
            startBlinkLoop();
            refreshExpressionTexture();
        }, 150);
    }, nextBlinkDelay);
};

const stopBlinkLoop = () => {
    if (blinkTimeoutId) {
        clearTimeout(blinkTimeoutId);
        blinkTimeoutId = null;
    }
    isBlinking.value = false;
};

// 口パク（リップシンク）ループの制御
let talkIntervalId: NodeJS.Timeout | null = null;
const startTalkLoop = () => {
    stopTalkLoop();
    if (!expressionTalkTexture) return;

    talkIntervalId = setInterval(() => {
        isMouthOpen.value = !isMouthOpen.value;
        refreshExpressionTexture();
    }, 150); // 150ms 周期で口を開閉
};

const stopTalkLoop = () => {
    if (talkIntervalId) {
        clearInterval(talkIntervalId);
        talkIntervalId = null;
    }
    isMouthOpen.value = false;
    refreshExpressionTexture();
};

// 表情の位置合わせ（Transform）の適用
const applyExpressionTransform = () => {
    if (!expressionSprite) return;
    const found = activeExpression.value;
    if (!found) {
        expressionSprite.x = 512 / 2;
        expressionSprite.y = 683 / 2;
        expressionSprite.scale.set(1);
        expressionSprite.rotation = 0;
        return;
    }

    // previewStateがある場合でも、それが現在の衣装(outfit)および表情アセットのIDと一致する場合のみプレビューの調整値を適用する。
    // 衣装変更などでIDがずれている場合は、アセット本来の設定値（found.*）を優先する。
    const preview = previewState.value;
    const isMatchingPreview = preview &&
                              preview.outfitId === activeOutfit.value?.id &&
                              preview.expressionId === found.id;

    const ox = isMatchingPreview ? (preview?.expressionOffsetX ?? 0) : (found.offsetX ?? 0);
    const oy = isMatchingPreview ? (preview?.expressionOffsetY ?? 0) : (found.offsetY ?? 0);
    const sc = isMatchingPreview ? (preview?.expressionScale ?? 1) : (found.scale ?? 1);
    const rot = isMatchingPreview ? (preview?.expressionRotation ?? 0) : (found.rotation ?? 0);

    // エディタが保存するオフセットは元衣装キャンバス上のピクセル値。
    // 固定UI幅ではなく、現在のnofaceテクスチャが実際に表示される倍率へ変換する。
    const scaledOx = ox * bodyTextureDisplayScale;
    const scaledOy = oy * bodyTextureDisplayScale;

    // 中央原点に対するオフセット調整
    expressionSprite.x = (512 / 2) + scaledOx;
    expressionSprite.y = (683 / 2) + scaledOy;
    
    retryTransformCount = 0;
    if (retryTransformTimeoutId) {
        clearTimeout(retryTransformTimeoutId);
        retryTransformTimeoutId = null;
    }

    expressionSprite.scale.set(bodyTextureDisplayScale * sc);
    
    // 回転の適用 (角度からラジアン)
    expressionSprite.rotation = rot * (Math.PI / 180);
};

// アセット単位の版数クエリを含む完全なURLで変更を監視する。
let lastBodyPath = '';
let lastExpressionPath = '';
let lastSlotRigKey = '';
let slotRigFallbackFailedKey = '';
let canLoadViewerAssets = false;

watch(activeSlotRigKey, async (nextRig) => {
    if (!canLoadViewerAssets) return;
    const nextKey = nextRig?.key || '';
    if (nextKey === lastSlotRigKey) return;
    lastSlotRigKey = nextKey;
    slotRigFallbackFailedKey = '';
    if (nextRig) {
        await loadSlotRig(nextRig.manifestUrl, nextRig.sheetImageUrlHint, nextRig.key);
    } else {
        slotRigLoadGeneration++;
        deactivateSlotRig();
        lastBodyPath = currentBodyPath.value;
        lastExpressionPath = currentExpressionPath.value;
        await loadMascotAssets(lastBodyPath, lastExpressionPath);
    }
}, { flush: 'sync' });

watch([currentBodyPath, currentExpressionPath], async ([newBodyPath, newExpressionPath]) => {
    if (!canLoadViewerAssets) return;
    const activeKey = activeSlotRigKey.value?.key || '';
    if (activeKey && slotRigFallbackFailedKey !== activeKey) {
        return;
    }
    if (newBodyPath !== lastBodyPath || newExpressionPath !== lastExpressionPath) {
        lastBodyPath = newBodyPath;
        lastExpressionPath = newExpressionPath;
        await loadMascotAssets(newBodyPath, newExpressionPath);
    }
}, { flush: 'sync' });

// SlotRig の感情・アクション・発話状態を再ロードなしで即時反映する
watch([currentEmotion, effectiveSlotRigActionId, isSpeaking], ([emotion, actionId, speaking], [, prevActionId]) => {
    if (!isSlotRigActive.value || !slotRigRenderer) return;
    slotRigRenderer.setState({
        emotion,
        actionId,
        isSpeaking: speaking,
    });
    if (actionId !== prevActionId) {
        notifySlotRigBounds();
    }
});

// プリロード対象アセットURL集合が変化したときのみプリロードを実行する
watch(preloadAssetSignature, (nextSignature, prevSignature) => {
    if (nextSignature === prevSignature || !activeMascot.value) return;
    preloadMascotAssets(activeMascot.value);
});

// isSpeaking（音声再生状態）を監視して口パクの開始・停止
watch(isSpeaking, (speaking) => {
    if (speaking) {
        startTalkLoop();
    } else {
        stopTalkLoop();
    }
});

// アニメーション状態フラグの監視による表示更新
watch([isBlinking, isMouthOpen], () => {
    refreshExpressionTexture();
});

// 表情の位置・スケール等の設定変更を監視
watch([
    () => activeExpression.value,
    () => previewState.value?.expressionId,
    () => previewState.value?.expressionOffsetX,
    () => previewState.value?.expressionOffsetY,
    () => previewState.value?.expressionScale,
    () => previewState.value?.expressionRotation
], () => {
    applyExpressionTransform();
}, { deep: true });

// 既定の正面画像は上に移動されました

// トータルスケール値の計算 (余計な縮小スケールを廃止し、設定スライダーの scale 値を等倍基準としてそのまま適用。ただしコンパクトモード時は 0.5 固定とする)
const totalMascotScale = computed(() => {
    if (windowMode.value === 'compact') {
        return 0.5;
    }
    return mascotScale.value || 1.0;
});

// マスコットキャラクターの表示スタイル（統合モードでは保存された比率位置に絶対配置する）
const mascotCharacterStyle = computed(() => {
    if (windowMode.value === 'integrated') {
        const x = clamp01(integratedMascotXRatio.value ?? 0.5);
        const y = clamp01(integratedMascotYRatio.value ?? 0.5);
        return {
            position: 'absolute' as const,
            left: `${(x * 100).toFixed(2)}%`,
            top: `${(y * 100).toFixed(2)}%`,
            transform: `translate(-50%, -50%) scale(${totalMascotScale.value})`,
            transformOrigin: 'center center'
        };
    }
    return {
        transform: `scale(${totalMascotScale.value})`,
        transformOrigin: windowMode.value === 'compact' ? 'bottom center' : 'center center'
    };
});

const getNonTransparentBounds = (img: HTMLImageElement) => {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 1;
    canvas.height = img.naturalHeight || 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { top: 0, bottom: canvas.height, left: 0, right: canvas.width };
    
    ctx.drawImage(img, 0, 0);
    let imgData;
    try {
        imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    } catch (e) {
        return { top: 0, bottom: canvas.height, left: 0, right: canvas.width };
    }
    const data = imgData.data;
    
    let minX = canvas.width;
    let maxX = 0;
    let minY = canvas.height;
    let maxY = 0;
    
    for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
            const alpha = data[(y * canvas.width + x) * 4 + 3];
            if (alpha > 0) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }
    
    if (maxX < minX || maxY < minY) {
        return { top: 0, bottom: canvas.height, left: 0, right: canvas.width };
    }
    
    return { top: minY, bottom: maxY, left: minX, right: maxX };
};



const toggleChat = () => {
    if (window.electronAPI) {
        window.electronAPI.toggleChat();
    }
};

const openSettings = () => {
    if (window.electronAPI) {
        window.electronAPI.openSettings();
    }
};

// --- ドラッグおよびクリックの制御 ---
// 統合モードではウィンドウ内でマスコット自体を移動し、それ以外のモードではウィンドウごと移動する
const mascotWrapper = ref<HTMLElement | null>(null);
const isDragging = ref(false);
let startMouseX = 0;
let startMouseY = 0;
let hasMoved = false;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

const onMouseDown = (e: MouseEvent) => {
    if (e.button === 0) {
        isDragging.value = true;
        startMouseX = e.screenX;
        startMouseY = e.screenY;
        hasMoved = false;

        if (windowMode.value !== 'integrated' && window.electronAPI && window.electronAPI.dragWindow) {
            window.electronAPI.dragWindow({ dx: 0, dy: 0, isStart: true });
        }

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
    }
};

const onMouseMove = (e: MouseEvent) => {
    if (!isDragging.value) return;

    if (e.buttons !== 1) {
        onMouseUp();
        return;
    }

    const dx = e.screenX - startMouseX;
    const dy = e.screenY - startMouseY;

    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        hasMoved = true;
        if (windowMode.value === 'integrated') {
            // マスコット表示エリアに対する縦横比率で位置を更新（ウィンドウサイズ可変に対応）
            const rect = mascotWrapper.value?.getBoundingClientRect();
            if (rect && rect.width > 0 && rect.height > 0) {
                integratedMascotXRatio.value = clamp01((integratedMascotXRatio.value ?? 0.5) + dx / rect.width);
                integratedMascotYRatio.value = clamp01((integratedMascotYRatio.value ?? 0.5) + dy / rect.height);
            }
        } else if (window.electronAPI && window.electronAPI.dragWindow) {
            window.electronAPI.dragWindow({ dx, dy });
        }
        startMouseX = e.screenX;
        startMouseY = e.screenY;
    }
};

const onMouseUp = () => {
    if (!isDragging.value) return;
    isDragging.value = false;

    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);

    if (windowMode.value === 'integrated') {
        if (hasMoved) {
            configStore.saveConfig();
        }
    } else if (window.electronAPI && window.electronAPI.dragWindow) {
        window.electronAPI.dragWindow({ dx: 0, dy: 0, isEnd: true });
    }

    if (!hasMoved) {
        toggleChat();
    }
};

// --- Ctrl + マウスホイールによるその場サイズ変更 ---
const onWheel = (e: WheelEvent) => {
    if (windowMode.value === 'compact') return; // コンパクト表示時はサイズ変更無効
    if (e.ctrlKey) {
        e.preventDefault(); // 既定のズーム動作を抑制
        
        const scaleStep = 0.1;
        const currentScale = configStore.mascotScale || 1.0;
        let newScale = currentScale;
        
        if (e.deltaY < 0) {
            // 上スクロール -> 拡大
            newScale = Math.min(2.0, currentScale + scaleStep);
        } else {
            // 下スクロール -> 縮小
            newScale = Math.max(0.5, currentScale - scaleStep);
        }
        
        // 小数点第1位までに丸める (浮動小数点の誤差対策)
        newScale = Math.round(newScale * 10) / 10;
        
        if (newScale !== currentScale && window.electronAPI && window.electronAPI.setMascotScale) {
            window.electronAPI.setMascotScale(newScale);
        }
    }
};

// ---- Watchers ----
// 感情変化のリアクティブ監視による演出アニメーション
watch(() => mascotStore.currentEmotion, () => {
    emotionClass.value = 'emotion-pop';
    if (emotionTimeoutId !== null) clearTimeout(emotionTimeoutId);
    emotionTimeoutId = setTimeout(() => {
        emotionClass.value = '';
        emotionTimeoutId = null;
    }, 600);
});

// ウィンドウモードが変更された場合の透過状態リセット
watch(windowMode, (newMode) => {
    if (newMode !== 'split' && window.electronAPI && window.electronAPI.setIgnoreMouseEvents) {
        window.electronAPI.setIgnoreMouseEvents(false);
    }
});

// --- マウス透過の動的制御 ---
const handleWindowMouseMove = (e: MouseEvent) => {
    // マスコットウィンドウ（#mascot）以外ではマウス透過の動的制御は行わない
    if (window.location.hash !== '#mascot') return;

    // 統合・コンパクトモードなど、分割モード以外ではマウスイベントの透過制御は行わない（透過を解除する）
    if (windowMode.value && windowMode.value !== 'split') {
        if (window.electronAPI && window.electronAPI.setIgnoreMouseEvents) {
            window.electronAPI.setIgnoreMouseEvents(false);
        }
        return;
    }

    // 初期ロードが完了していない、またはアセットロード中、あるいはトランジション中は判定をスキップする
    if (!isReady.value || isAssetsLoading.value || isTransitioning.value) return;

    // ドラッグ中は透過処理をスキップしてドラッグ操作の追従を維持する
    if (isDragging.value) return;

    if (!window.electronAPI || !window.electronAPI.setIgnoreMouseEvents) return;
    
    const target = e.target as HTMLElement;
    if (!target) return;
    
    const isOnInteractiveElement =
        target.closest('.mascot-character') !== null ||
        target.closest('.mascot-quick-control-bar') !== null;
    
    window.electronAPI.setIgnoreMouseEvents(!isOnInteractiveElement);
};

onMounted(async () => {
    // 起動直後はマウスクリックを受け付ける（透過しない）ようにリセット（マスコットウィンドウのみ）
    if (window.location.hash === '#mascot' && window.electronAPI && window.electronAPI.setIgnoreMouseEvents) {
        window.electronAPI.setIgnoreMouseEvents(false);
    }

    // PixiJS Application の初期化
    if (pixiCanvas.value) {
        try {
            const app = new Application();
            await app.init({
                canvas: pixiCanvas.value,
                width: 512,
                height: 683,
                backgroundAlpha: 0,
                resolution: window.devicePixelRatio || 1,
                autoDensity: true
            });
            if (isUnmounted) {
                app.destroy({ removeView: true });
                return;
            }
            pixiApp = app;
            console.log('[MascotViewer] PixiJS Application initialized successfully.');

            // マスコットの描画構造を構築
            mascotContainer = new Container();
            pixiApp.stage.addChild(mascotContainer);

            bodySprite = new Sprite();
            expressionSprite = new Sprite();
            mascotContainer.addChild(bodySprite);
            mascotContainer.addChild(expressionSprite);

            // マスコットのアセットをプリロード
            if (activeMascot.value) {
                preloadMascotAssets(activeMascot.value);
            }
        } catch (err) {
            console.error('[MascotViewer] Failed to initialize PixiJS Application:', err);
        }
    }

    // ストアの設定データを初期ロード
    if (isUnmounted) return;
    if (!configStore.isLoaded) {
        await configStore.loadConfig();
    }
    if (isUnmounted) return;

    // マウス透過制御用のイベント登録
    window.addEventListener('mousemove', handleWindowMouseMove);

    if (window.electronAPI) {
        // プレビュー状態の購読
        unsubscribePreview = window.electronAPI.onApplyPreviewState((state: any) => {
            const prevOutfitId = activeOutfit.value?.id;
            const prevPoseId = activePose.value?.id;

            const nextOutfitId = state?.outfitId;
            const nextPoseId = state?.poseId;

            // 衣装かポーズが実際に変わる場合のみトランジションロックをトリガー
            if (prevOutfitId !== nextOutfitId || prevPoseId !== nextPoseId) {
                triggerTransitionLock();
            }
            previewState.value = state;
        });

        // チャットウィンドウ開閉の検知
        window.electronAPI.onChatToggled((visible: boolean) => {
            isChatVisible.value = visible;
        });

        // 後方互換性および外部連携のための感情変化イベントの検知
        window.electronAPI.onEmotionChanged((emotion: string) => {
            mascotStore.setEmotion(emotion);
        });

        // 設定更新の購読
        unsubscribeConfig = window.electronAPI.onConfigUpdated((newConfig: any) => {
            console.log('[MascotViewer] Config updated via IPC:', newConfig);
            
            const prevMascotId = configStore.activeMascotId;
            const prevOutfitId = activeOutfit.value?.id;
            const prevPoseId = activePose.value?.id;
            
            const nextMascotId = newConfig.activeMascotId || prevMascotId;
            const nextMascots = newConfig.mascots || configStore.mascots;
            const nextMascot = nextMascots.find((m: any) => m.id === nextMascotId);
            const nextOutfitId = nextMascot ? nextMascot.currentOutfitId : null;
            const nextPoseId = nextMascot ? nextMascot.currentPoseId : null;
            
            // 見た目が実際に変わる場合のみトランジションロックをトリガーする
            const isVisualChanged = prevMascotId !== nextMascotId || 
                                    prevOutfitId !== nextOutfitId || 
                                    prevPoseId !== nextPoseId;
                                    
            if (isVisualChanged) {
                triggerTransitionLock();
            }
            
            configStore.updateConfig(newConfig);
            // 正式な設定が届いたらプレビュー状態をクリアする
            previewState.value = null;
        });

        // タイマー満了イベントの購読
        unsubscribeTimer = window.electronAPI.onTimerTrigger(async (memo: string, options) => {
            console.log('[MascotViewer] Timer triggered via IPC:', memo);

            // 表情を「surprised」に変更
            mascotStore.setEmotion('surprised');

            // 吹き出しを表示
            balloonText.value = memo;
            balloonVisible.value = true;

            // 8秒後に吹き出しを消す
            if (balloonTimeoutId) clearTimeout(balloonTimeoutId);
            balloonTimeoutId = setTimeout(() => {
                balloonVisible.value = false;
            }, 8000);

            // VOICEVOX/IrodoriTTSによる音声合成と再生
            const voiceEngine = activeMascot.value?.aiConfig?.voice?.engine || selectedVoiceEngine.value || 'voicevox';
            const speakerId = activeMascot.value?.aiConfig?.voice?.speaker_id !== undefined 
                ? activeMascot.value.aiConfig.voice.speaker_id 
                : (voicevoxSpeaker.value !== undefined ? voicevoxSpeaker.value : 2);
            const voicevoxEndpointUrl = voicevoxEndpoint.value || 'http://localhost:50021';
            const irodoriEndpointUrl = irodoriEndpoint.value || 'http://127.0.0.1:8088';
            const irodoriModelName = activeMascot.value?.aiConfig?.voice?.irodori_model || irodoriModel.value || 'irodori-tts-500m-v3';
            const irodoriVoiceName = activeMascot.value?.aiConfig?.voice?.irodori_voice || irodoriVoice.value || 'default';
            const irodoriLoraPath = activeMascot.value?.aiConfig?.voice?.irodori_lora || irodoriLora.value || '';
            const irodoriSpeedValue = activeMascot.value?.aiConfig?.voice?.irodori_speed ?? irodoriSpeed.value;
            const irodoriCaptionValue = activeMascot.value?.aiConfig?.voice?.irodori_caption || irodoriCaption.value || '';

            if (useTts.value && options?.speak !== false && window.electronAPI) {
                try {
                    const dict = activeMascot.value?.aiConfig?.ttsDictionary;
                    const normalizedMemo = stripResidualAsterisks(normalizeTextForTts(memo, dict));
                    let audio = null;
                    if (voiceEngine === 'irodori') {
                        audio = await window.electronAPI.synthesizeIrodori(normalizedMemo, irodoriEndpointUrl, irodoriModelName, irodoriVoiceName, 'surprised', irodoriLoraPath, irodoriSpeedValue, irodoriCaptionValue);
                    } else {
                        audio = await window.electronAPI.synthesizeVoicevox(normalizedMemo, speakerId, voicevoxEndpointUrl);
                    }
                    if (audio) {
                        playlist.stop();
                        playlist.push(audio);
                    }
                } catch (err) {
                    console.error('[MascotViewer] Failed to synthesize timer alert voice:', err);
                }
            }
        });
    }

    // 設定とイベント登録が揃った時点の選択から読み込みを始める。
    if (isUnmounted) return;
    canLoadViewerAssets = true;
    const initialRig = activeSlotRigKey.value;
    if (initialRig) {
        lastSlotRigKey = initialRig.key;
        await loadSlotRig(initialRig.manifestUrl, initialRig.sheetImageUrlHint, initialRig.key);
    } else {
        lastBodyPath = currentBodyPath.value;
        lastExpressionPath = currentExpressionPath.value;
        if (lastBodyPath || lastExpressionPath) {
            await loadMascotAssets(lastBodyPath, lastExpressionPath);
        } else {
            isReady.value = true;
        }
    }
});



onUnmounted(() => {
    isUnmounted = true;
    if (emotionTimeoutId !== null) {
        clearTimeout(emotionTimeoutId);
        emotionTimeoutId = null;
    }
    loadGeneration++;
    slotRigLoadGeneration++;
    preloadGeneration++;
    stopBlinkLoop();
    stopTalkLoop();
    if (transitionTimeoutId) {
        clearTimeout(transitionTimeoutId);
        transitionTimeoutId = null;
    }
    if (retryTransformTimeoutId) {
        clearTimeout(retryTransformTimeoutId);
        retryTransformTimeoutId = null;
    }
    slotRigRenderer?.dispose();
    slotRigRenderer = null;
    if (bodySprite) bodySprite.texture = Texture.EMPTY;
    if (expressionSprite) expressionSprite.texture = Texture.EMPTY;
    expressionNormalTexture = null;
    expressionCloseTexture = null;
    expressionTalkTexture = null;
    releaseAllViewerAssets();

    if (pixiApp) {
        if (mascotContainer) {
            mascotContainer.destroy({ children: true });
            mascotContainer = null;
        }
        pixiApp.destroy({ removeView: true });
        pixiApp = null;
        console.log('[MascotViewer] PixiJS Application destroyed.');
    }

    window.removeEventListener('mousemove', handleWindowMouseMove);

    if (unsubscribePreview) {
        unsubscribePreview();
    }
    if (unsubscribeConfig) {
        unsubscribeConfig();
    }
    if (unsubscribeTimer) {
        unsubscribeTimer();
    }
    if (balloonTimeoutId) {
        clearTimeout(balloonTimeoutId);
    }
});
</script>

<template>
    <div ref="mascotWrapper" class="mascot-wrapper app-dark" :class="{ 'is-compact': windowMode === 'compact', 'is-integrated': windowMode === 'integrated', 'is-ready': isReady && !isAssetsLoading }">
        <!-- 背景レイヤー -->
        <div class="mascot-background" :style="mascotBackgroundStyle"></div>
        <!-- ローディングインジケーター -->
        <div v-if="isAssetsLoading || !isReady" class="mascot-loading-overlay">
            <i class="pi pi-spin pi-spinner text-4xl text-brand-500"></i>
        </div>
        <!-- マスコットのキャラクター描画部分 (トータルスケールで拡大縮小。統合モードでは比率位置に絶対配置) -->
        <div
            class="mascot-character"
            :style="mascotCharacterStyle"
            @mousedown="onMouseDown"
            @contextmenu.prevent="openSettings"
            @dragstart.prevent
            @wheel="onWheel"
        >
            <!-- 吹き出し -->
            <transition name="fade">
                <div v-if="balloonVisible" class="speech-balloon no-drag">
                    <p>{{ balloonText }}</p>
                </div>
            </transition>

            <div class="mascot-visual" :class="[emotionClass, { 'is-slot-rig': isSlotRigActive }]">
                <!-- PixiJS 描画キャンバス -->
                <canvas ref="pixiCanvas" v-show="!isSlotRigActive" class="pixi-canvas"></canvas>
                <!-- SlotAttachmentRig 2D 描画キャンバス -->
                <canvas ref="slotRigCanvas" v-show="isSlotRigActive" class="slot-rig-canvas"></canvas>

                <!-- キャラクター本体表示 (画像以外はフォールバックテキストで表示、画像はPixiJS/SlotRigで描画) -->
                <template v-if="!isAssetsLoading && !isSlotRigActive">
                    <!-- ポーズ優先 -->
                    <template v-if="activePose">
                        <span v-if="!isImage(activePose.path)" class="preview-base-avatar">{{ activePose.path }}</span>
                    </template>
                    <!-- ポーズがなければ服装 -->
                    <template v-else-if="activeOutfit">
                        <span v-if="!isImage(activeOutfit.path)" class="preview-base-avatar">{{ activeOutfit.path }}</span>
                    </template>
                    <!-- 何もなければベースアバター -->
                    <template v-else-if="activeMascot">
                        <span v-if="(!defaultFrontAvatar || !isImage(defaultFrontAvatar.path)) && !isImage(activeMascot.avatar)" class="preview-base-avatar">
                            {{ defaultFrontAvatar?.path || activeMascot.avatar }}
                        </span>
                    </template>
                    <span v-else class="preview-base-avatar">🤖</span>
                    
                    <!-- 表情レイヤー (画像以外はフォールバックの絵文字表示、画像はPixiJSで描画) -->
                    <span v-if="!isImage(activeExpressionEmoji)" class="preview-layer expression" :style="activeExpressionStyle">{{ activeExpressionEmoji }}</span>
                </template>
            </div>
        </div>
        <MascotQuickControlBar
            v-if="windowMode !== 'compact' && isReady && activeMascot"
            :outfits="availableOutfits"
            :active-outfit-id="activeOutfit?.id || activeMascot.currentOutfitId || ''"
            :actions="availableActions"
            :active-action-id="isSlotRigActive ? effectiveSlotRigActionId : (activePose?.id || '')"
            :is-slot-rig-active="isSlotRigActive"
            :disabled="isAssetsLoading || isTransitioning || isQuickSelectionSaving"
            @select-outfit="handleSelectOutfit"
            @select-action="handleSelectAction"
        />
    </div>
</template>

<style scoped>
.speech-balloon {
    position: absolute;
    bottom: 100%;
    left: 50%;
    transform: translateX(-50%) translateY(-10px);
    background: rgba(255, 255, 255, 0.95);
    border: 2px solid var(--color-primary);
    border-radius: 16px;
    padding: 10px 16px;
    width: max-content;
    max-width: 250px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.15);
    z-index: 100;
    color: #1e293b;
    font-size: 14px;
    font-weight: 500;
    text-align: center;
    word-break: break-all;
}

.speech-balloon::after {
    content: '';
    position: absolute;
    top: 100%;
    left: 50%;
    transform: translateX(-50%);
    border-width: 10px 8px 0;
    border-style: solid;
    border-color: rgba(255, 255, 255, 0.95) transparent transparent;
    display: block;
    width: 0;
}

.speech-balloon::before {
    content: '';
    position: absolute;
    top: 100%;
    left: 50%;
    transform: translateX(-50%);
    border-width: 12px 10px 0;
    border-style: solid;
    border-color: var(--color-primary) transparent transparent;
    display: block;
    width: 0;
    z-index: -1;
    margin-top: 1px;
}

.speech-balloon p {
    margin: 0;
    line-height: 1.4;
}

.fade-enter-active, .fade-leave-active {
    transition: opacity 0.3s, transform 0.3s;
}

.fade-enter-from, .fade-leave-to {
    opacity: 0;
    transform: translateX(-50%) translateY(0px);
}

.mascot-background {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: -1;
    pointer-events: none;
}

.mascot-wrapper {
    container-type: size;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    position: relative;
}

.mascot-character {
    display: flex;
    flex-direction: column;
    align-items: center;
    cursor: grab;
    user-select: none;
    transform-origin: center center;
    transition: transform 0.1s ease-out, opacity 0.25s ease-in-out;
    opacity: 0;
}

.mascot-wrapper.is-ready .mascot-character {
    opacity: 1;
}

.mascot-character:active {
    cursor: grabbing;
}

.mascot-visual {
    width: 512px;
    height: 683px;
    position: relative; /* フレックスコンテナ内のフロー配置に戻す */
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 250px;
    animation: float 4s ease-in-out infinite;
    filter: drop-shadow(0 8px 16px rgba(0, 0, 0, 0.15));
}

.is-compact .mascot-visual {
    margin-bottom: -60px; /* 下部の透明余白分を相殺して底面に密着させる */
}

.mascot-wrapper.is-compact {
    width: 100% !important;
    height: 100% !important;
    justify-content: flex-end !important;
}

/* 統合モードではマスコット表示エリア（親セクション）いっぱいに広げ、比率位置の基準にする */
.mascot-wrapper.is-integrated {
    width: 100% !important;
    height: 100% !important;
}

/* スマホ縦画面では、固定キャンバスを上部セクション内へ収める */
@media (max-width: 480px) and (hover: none) and (pointer: coarse) {
    .mascot-wrapper.is-integrated .mascot-visual {
        width: min(512px, 100vw, calc(31.48dvh - 12px));
        height: auto;
        aspect-ratio: 512 / 683;
    }
}

/* コンテナクエリ対応WebViewでは、safe-areaを含む親セクションの実寸で計算する */
@supports (width: 1cqw) {
    @media (max-width: 480px) and (hover: none) and (pointer: coarse) {
        .mascot-wrapper.is-integrated .mascot-visual {
            width: min(512px, 100cqw, calc(74.96cqh - 12px));
        }
    }
}

.is-compact .mascot-character {
    transform-origin: bottom center !important;
}

.preview-base-avatar {
    position: absolute;
    z-index: 1;
}

.preview-layer {
    position: absolute;
}

.preview-layer.outfit {
    transform: translateY(30px) scale(0.85);
    z-index: 2;
}

.preview-layer.expression {
    transform: translateY(0px) scale(0.406);
    z-index: 4;
}

.preview-layer.pose {
    transform: translateX(-40px) translateY(10px) scale(0.6);
    z-index: 3;
}

.hover-tip {
    font-size: 11px;
    background: rgba(0, 0, 0, 0.6);
    color: rgba(255, 255, 255, 0.8);
    padding: 2px 8px;
    border-radius: 10px;
    transform-origin: center top;
    opacity: 0;
    transition: opacity 0.3s ease;
    pointer-events: none;
}

.mascot-character:hover .hover-tip {
    opacity: 1;
}

.control-panel {
    display: flex;
    gap: 12px;
    background: rgba(18, 18, 18, 0.6);
    backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.08);
    padding: 6px 12px;
    border-radius: 20px;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.2);
    transform-origin: center top; /* 逆スケール変形の基準点を上部に設定し、マージン計算を安定化 */
    z-index: 10;
}

.control-btn {
    background: transparent;
    border: none;
    color: rgba(255, 255, 255, 0.6);
    font-size: 16px;
    cursor: pointer;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.2s ease;
}

.control-btn:hover {
    color: #fff;
    background: rgba(255, 255, 255, 0.1);
}

.control-btn.active {
    color: var(--color-primary); /* パープルのアクセント */
    background: var(--color-primary-alpha-15);
}

.mascot-visual.emotion-pop {
    animation: popIn 0.5s cubic-bezier(0.175, 0.885, 0.32, 1.275) forwards;
}

@keyframes float {
    0%, 100% {
        transform: translateY(0);
    }
    50% {
        transform: translateY(-8px);
    }
}

@keyframes popIn {
    0% {
        transform: scale(0.6);
        opacity: 0.5;
    }
    50% {
        transform: scale(1.2);
    }
    100% {
        transform: scale(1.0);
        opacity: 1;
    }
}

/* 画像アセットレイヤー用のスタイル */
.preview-full-img {
    position: absolute;
    width: 100%;
    height: 100%;
    object-fit: contain;
    z-index: 1;
}
.preview-layer-img {
    position: absolute;
    object-fit: contain;
    pointer-events: none;
}
.preview-layer-img.expression {
    width: 171px;
    height: 171px;
    z-index: 4;
}

.pixi-canvas,
.slot-rig-canvas {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    z-index: 10;
    background-color: transparent !important;
}

.mascot-visual.is-slot-rig {
    animation: none;
}

.mascot-loading-overlay {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
}

</style>
