import type MascotAsset from './mascot-asset';
import type MascotData from './mascot-data';
import type {
    MascotSlotRigRef,
    SlotRigActionEntry,
    SlotRigEmotionEntry,
    SlotRigFaceRect,
    SlotRigManifest,
    SlotRigNormalizedFaceRect,
} from './slot-rig-types';

const EMOTION_PART_KEYS = [
    'eye_open',
    'eye_close',
    'mouth_close',
    'mouth_open2',
    'mouth_open',
    'face_tint',
] as const;

/** SillyTavern 28 感情・日本語・簡易感情名に対する候補キー対応表 */
const EMOTION_CANDIDATE_MAP: Record<string, string[]> = {
    admiration: ['admiration', '賞賛'],
    amusement: ['amusement', '面白がり'],
    anger: ['anger', '怒り', 'angry', 'annoyance'],
    angry: ['anger', 'angry', 'annoyance', 'disgust', '怒り', '苛立ち'],
    annoyance: ['annoyance', '苛立ち', 'anger'],
    approval: ['approval', '賛同'],
    caring: ['caring', '気遣い'],
    confusion: ['confusion', '混乱'],
    curiosity: ['curiosity', '好奇心'],
    desire: ['desire', '欲求'],
    disappointment: ['disappointment', '失望'],
    disapproval: ['disapproval', '不賛成'],
    disgust: ['disgust', '嫌悪'],
    embarrassment: ['embarrassment', '当惑'],
    excitement: ['excitement', '興奮'],
    fear: ['fear', '恐れ'],
    gratitude: ['gratitude', '感謝'],
    grief: ['grief', '深い悲しみ', 'sadness'],
    happy: ['joy', 'happy', 'amusement', 'excitement', 'love', 'admiration', 'approval', 'gratitude', 'optimism', 'pride', 'relief', '笑顔', '喜び'],
    joy: ['joy', '喜び', 'happy', 'smile'],
    love: ['love', '愛情'],
    nervousness: ['nervousness', '緊張'],
    neutral: ['neutral', 'normal', '通常', '普通'],
    normal: ['normal', 'neutral', '通常', '普通'],
    optimism: ['optimism', '楽観'],
    pride: ['pride', '誇り'],
    realization: ['realization', '気づき'],
    relief: ['relief', '安堵'],
    remorse: ['remorse', '後悔'],
    sad: ['sadness', 'sad', 'grief', 'remorse', 'disappointment', 'disapproval', '悲しみ', '深い悲しみ'],
    sadness: ['sadness', '悲しみ', 'sad', 'grief'],
    surprise: ['surprise', '驚き', 'surprised'],
    surprised: ['surprise', 'surprised', 'curiosity', 'realization', 'confusion', '驚き'],
    '通常': ['normal', 'neutral', '通常'],
    '喜び': ['joy', 'happy', '喜び'],
    '悲しみ': ['sadness', 'sad', '悲しみ'],
    '怒り': ['anger', 'angry', '怒り'],
    '驚き': ['surprise', 'surprised', '驚き'],
};

const MOUTH_FRAME_NORMALIZATION_MAP: Record<string, string> = {
    close: 'mouth_close',
    mouth_close: 'mouth_close',
    open2: 'mouth_open2',
    mouth_open2: 'mouth_open2',
    open: 'mouth_open',
    mouth_open: 'mouth_open',
};

function hasValidManifestPath(ref: MascotSlotRigRef | null | undefined): ref is MascotSlotRigRef {
    return Boolean(ref && typeof ref.manifestPath === 'string' && ref.manifestPath.trim().length > 0);
}

/** 衣装固有の slotRig を優先し、無ければマスコット直下のレガシー slotRig を返す。 */
export function resolveActiveSlotRigRef(
    mascot: Partial<MascotData> | null | undefined,
    outfit: Partial<MascotAsset> | null | undefined,
): MascotSlotRigRef | null {
    if (hasValidManifestPath(outfit?.slotRig)) {
        return outfit.slotRig;
    }
    if (hasValidManifestPath(mascot?.slotRig)) {
        return mascot.slotRig;
    }
    return null;
}

/** slotRig 参照とマニフェストからスプライトシート画像のパス（クエリ維持）を解決する。 */
export function resolveSlotRigSheetPath(
    slotRigRef: MascotSlotRigRef,
    manifest?: Partial<SlotRigManifest> | null,
): string {
    if (typeof slotRigRef.sheetImagePath === 'string' && slotRigRef.sheetImagePath.trim().length > 0) {
        return slotRigRef.sheetImagePath;
    }

    const rawManifestPath = slotRigRef.manifestPath || '';
    const queryIndex = rawManifestPath.indexOf('?');
    const basePath = queryIndex >= 0 ? rawManifestPath.slice(0, queryIndex) : rawManifestPath;
    const querySuffix = queryIndex >= 0 ? rawManifestPath.slice(queryIndex) : '';
    const sheetFileName = (manifest?.sheetImage && manifest.sheetImage.trim()) || 'character_sheet.png';
    const lastSlash = basePath.lastIndexOf('/');
    const dirPrefix = lastSlash >= 0 ? basePath.slice(0, lastSlash + 1) : '';
    return `${dirPrefix}${sheetFileName}${querySuffix}`;
}

/** マニフェストが参照する全シート（main / sheets / sequence）の相対パス解決済みマップを返す。 */
export function resolveSlotRigSheetEntries(
    slotRigRef: MascotSlotRigRef,
    manifest?: Partial<SlotRigManifest> | null,
): Record<string, string> {
    const rawManifestPath = slotRigRef.manifestPath || '';
    const queryIndex = rawManifestPath.indexOf('?');
    const basePath = queryIndex >= 0 ? rawManifestPath.slice(0, queryIndex) : rawManifestPath;
    const querySuffix = queryIndex >= 0 ? rawManifestPath.slice(queryIndex) : '';
    const lastSlash = basePath.lastIndexOf('/');
    const dirPrefix = lastSlash >= 0 ? basePath.slice(0, lastSlash + 1) : '';

    const entries: Record<string, string> = {
        main: resolveSlotRigSheetPath(slotRigRef, manifest),
    };

    const resolveRelativeSheet = (relPath: string | undefined): string | null => {
        if (!relPath || typeof relPath !== 'string') return null;
        const clean = relPath.trim().replace(/^\/+/, '');
        if (!clean || clean.includes('..') || clean.includes('\\')) return null;
        return `${dirPrefix}${clean}${querySuffix}`;
    };

    if (manifest?.sheets && typeof manifest.sheets === 'object') {
        for (const [sheetId, info] of Object.entries(manifest.sheets)) {
            if (!sheetId || sheetId === 'main') continue;
            const resolved = resolveRelativeSheet(info?.image);
            if (resolved) entries[sheetId] = resolved;
        }
    }

    if (manifest?.actions && typeof manifest.actions === 'object') {
        for (const [actionId, act] of Object.entries(manifest.actions)) {
            if (act?.kind !== 'sequence' || !act.sequence?.sheetImage) continue;
            const sheetId = act.sequence.sheetId || actionId;
            if (entries[sheetId]) continue;
            const resolved = resolveRelativeSheet(act.sequence.sheetImage);
            if (resolved) entries[sheetId] = resolved;
        }
    }

    return entries;
}

/** faceRect ({x, y, width, height} または後方互換 {x, y, w, h}) を正規化して返す。 */
export function normalizeSlotRigFaceRect(
    faceRect: SlotRigFaceRect | null | undefined,
): SlotRigNormalizedFaceRect | null {
    if (!faceRect || typeof faceRect !== 'object') return null;
    const x = Number(faceRect.x);
    const y = Number(faceRect.y);
    const width = Number(faceRect.width ?? faceRect.w);
    const height = Number(faceRect.height ?? faceRect.h);
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
        return null;
    }
    return { x, y, width, height };
}

/** マニフェストの口パク設定を正規化し、再生用スロットキー配列を返す。 */
export function getSlotRigLipSyncFrames(manifest: Partial<SlotRigManifest> | null | undefined): string[] {
    const includeClose = manifest?.lipSyncDefault?.includeClose === true;
    const rawFrames = manifest?.lipSyncDefault?.frames;

    if (Array.isArray(rawFrames) && rawFrames.length > 0) {
        const normalized = rawFrames
            .map((frame) => {
                const key = String(frame || '').trim();
                return MOUTH_FRAME_NORMALIZATION_MAP[key] || key;
            })
            .filter((frame) => frame.length > 0);

        if (normalized.length > 0) {
            if (includeClose && !normalized.includes('mouth_close')) {
                return ['mouth_close', ...normalized];
            }
            return normalized;
        }
    }

    return includeClose
        ? ['mouth_close', 'mouth_open2', 'mouth_open']
        : ['mouth_open2', 'mouth_open'];
}

/** 指定されたアクションIDに対応するアクション定義を解決する。 */
export function resolveSlotRigAction(
    manifest: Partial<SlotRigManifest> | null | undefined,
    preferredActionId?: string | null,
): { actionId: string; action: SlotRigActionEntry } {
    const actions = manifest?.actions || {};
    const actionKeys = Object.keys(actions);

    if (preferredActionId && Object.hasOwn(actions, preferredActionId) && actions[preferredActionId]) {
        return { actionId: preferredActionId, action: actions[preferredActionId] };
    }

    if (preferredActionId) {
        const normalized = preferredActionId.trim().toLowerCase();
        const matchedKey = actionKeys.find((key) => {
            const entry = actions[key];
            return key.toLowerCase() === normalized || entry?.label?.trim().toLowerCase() === normalized;
        });
        if (matchedKey && actions[matchedKey]) {
            return { actionId: matchedKey, action: actions[matchedKey] };
        }
    }

    if (Object.hasOwn(actions, 'idle') && actions.idle) {
        return { actionId: 'idle', action: actions.idle };
    }

    const firstKey = actionKeys[0];
    if (firstKey && actions[firstKey]) {
        return { actionId: firstKey, action: actions[firstKey] };
    }

    return { actionId: 'idle', action: { baseRegion: 'base' } };
}

function findEmotionInMap(
    emotions: Record<string, SlotRigEmotionEntry> | undefined,
    candidates: string[],
): { emotionId: string; emotion: SlotRigEmotionEntry } | null {
    if (!emotions || typeof emotions !== 'object') return null;
    const keys = Object.keys(emotions);
    if (keys.length === 0) return null;

    for (const candidate of candidates) {
        if (Object.hasOwn(emotions, candidate) && emotions[candidate]) {
            return { emotionId: candidate, emotion: emotions[candidate] };
        }
        const lowerCandidate = candidate.toLowerCase();
        const matchedKey: string | undefined = keys.find((key) => {
            const entry: SlotRigEmotionEntry | undefined = emotions[key];
            return (
                key.toLowerCase() === lowerCandidate
                || entry?.label?.trim().toLowerCase() === lowerCandidate
            );
        });
        if (matchedKey && emotions[matchedKey]) {
            return { emotionId: matchedKey, emotion: emotions[matchedKey] };
        }
    }

    return null;
}

function mergeMissingEmotionParts(
    primary: SlotRigEmotionEntry,
    fallbacks: SlotRigEmotionEntry[],
): SlotRigEmotionEntry {
    const merged: SlotRigEmotionEntry = { ...primary };
    for (const part of EMOTION_PART_KEYS) {
        if (merged[part]) continue;
        for (const fallback of fallbacks) {
            if (fallback[part]) {
                merged[part] = fallback[part];
                break;
            }
        }
    }
    return merged;
}

/** 階層モデルの優先順位に従って現在のアクション・感情に対応する表情スロットを解決する。 */
export function resolveSlotRigEmotion(
    manifest: Partial<SlotRigManifest> | null | undefined,
    actionEntry: SlotRigActionEntry | null | undefined,
    requestedEmotion?: string | null,
): { emotionId: string; emotion: SlotRigEmotionEntry } {
    const normalizedReq = (requestedEmotion || 'neutral').trim().toLowerCase();
    const candidates = Array.from(new Set([
        ...(normalizedReq ? [normalizedReq] : []),
        ...(EMOTION_CANDIDATE_MAP[normalizedReq] || []),
    ]));
    const normalCandidates = ['normal', 'neutral', '通常'];
    const baseNormalCandidates = ['neutral', 'normal', '通常'];

    const actionEmotions = actionEntry?.emotions;
    const baseEmotions = manifest?.emotions;
    const isOverrideOnly = actionEntry?.emotionMode === 'override_only';

    const hitActionTarget = findEmotionInMap(actionEmotions, candidates);
    const hitActionNormal = findEmotionInMap(actionEmotions, normalCandidates);
    const hitBaseTarget = isOverrideOnly ? null : findEmotionInMap(baseEmotions, candidates);
    const hitBaseNormal = isOverrideOnly ? null : findEmotionInMap(baseEmotions, baseNormalCandidates);

    const firstBaseKey = !isOverrideOnly && baseEmotions ? Object.keys(baseEmotions)[0] : undefined;
    const firstBaseHit = firstBaseKey && baseEmotions?.[firstBaseKey]
        ? { emotionId: firstBaseKey, emotion: baseEmotions[firstBaseKey] }
        : null;

    const orderedHits = [hitActionTarget, hitActionNormal, hitBaseTarget, hitBaseNormal, firstBaseHit].filter(
        (hit): hit is { emotionId: string; emotion: SlotRigEmotionEntry } => hit !== null,
    );

    if (orderedHits.length === 0) {
        return { emotionId: normalizedReq || 'neutral', emotion: {} };
    }

    const primary = orderedHits[0];
    if (isOverrideOnly) {
        // override_only 時は同アクション内の通常表情まででのみ欠損パーツを補完する
        const actionFallbacks = [hitActionTarget, hitActionNormal]
            .filter((hit): hit is { emotionId: string; emotion: SlotRigEmotionEntry } => hit !== null && hit !== primary)
            .map((hit) => hit.emotion);
        return {
            emotionId: primary.emotionId,
            emotion: mergeMissingEmotionParts(primary.emotion, actionFallbacks),
        };
    }

    const fallbackEmotions = orderedHits.slice(1).map((hit) => hit.emotion);
    return {
        emotionId: primary.emotionId,
        emotion: mergeMissingEmotionParts(primary.emotion, fallbackEmotions),
    };
}
