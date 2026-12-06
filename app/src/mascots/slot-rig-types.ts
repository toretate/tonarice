/**
 * =========================
 * SlotAttachmentRig 型定義 (tonarice_slot_rig_v1)
 * =========================
 */

/** mascot_config.json / 衣装に保存される SlotAttachmentRig 参照メタデータ */
export interface MascotSlotRigRef {
    /** フォーマット識別子 (例: "tonarice_slot_rig_v1") */
    format?: string;
    /** slot_rig.json のパスまたは URL */
    manifestPath: string;
    /** キャラクターシート画像のパスまたは URL（省略時は manifestPath と同一ディレクトリから解決） */
    sheetImagePath?: string;
    /** 最終更新日時 ISO 文字列 */
    updatedAt?: string;
}

/** スプライトシートまたはキャンバス上の矩形座標 */
export interface SlotRigRect {
    x: number;
    y: number;
    w: number;
    h: number;
}

/** 顔領域矩形（width/height または後方互換の w/h を許容） */
export interface SlotRigFaceRect {
    x: number;
    y: number;
    width?: number;
    height?: number;
    w?: number;
    h?: number;
}

/** 正規化済みの顔領域矩形 */
export interface SlotRigNormalizedFaceRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** アトラス上の切り出し矩形と論理キャンバス上の配置矩形 */
export interface SlotRigRegion {
    sheet: SlotRigRect;
    canvasPos: SlotRigRect;
}

/** 表情スロット定義 */
export interface SlotRigEmotionEntry {
    label?: string;
    eye_open?: string;
    eye_close?: string;
    mouth_close?: string;
    mouth_open2?: string;
    mouth_open?: string;
    face_tint?: string;
    [key: string]: string | undefined;
}

/** アクション時の顔パーツ追従トランスフォーム */
export interface SlotRigFaceTransform {
    x?: number;
    y?: number;
    scale?: number;
    rotation?: number;
}

/** アクション時の呼吸・揺れモーション設定 */
export interface SlotRigMotion {
    swayAmp?: number;
    hopAmp?: number;
    freq?: number;
    breathAmp?: number;
}

/** アクション（ポーズ／動作）定義 */
export interface SlotRigActionEntry {
    label?: string;
    baseRegion?: string;
    mouthSet?: string;
    motion?: SlotRigMotion;
    faceTransform?: SlotRigFaceTransform;
    /** 非正面アクション向けの顔領域矩形上書き */
    faceRect?: SlotRigFaceRect;
    /** 衣装基本表情との継承ポリシー */
    emotionMode?: 'inherit' | 'override_only';
    /** アクション専用の表情上書きマップ */
    emotions?: Record<string, SlotRigEmotionEntry>;
}

/** slot_rig.json マニフェスト全体 */
export interface SlotRigManifest {
    schemaVersion?: number;
    format?: string;
    name?: string;
    outfitId?: string;
    canvas?: {
        width: number;
        height: number;
    };
    faceRect?: SlotRigFaceRect;
    groundAnchor?: {
        x: number;
        y: number;
    };
    neckPivot?: {
        x: number;
        y: number;
    };
    lipSyncDefault?: {
        includeClose?: boolean;
        frames?: string[];
    };
    emotions?: Record<string, SlotRigEmotionEntry>;
    actions?: Record<string, SlotRigActionEntry>;
    regions?: Record<string, SlotRigRegion>;
    sheetImage?: string;
    sheetSize?: {
        width: number;
        height: number;
    };
    sheetScale?: number;
}
