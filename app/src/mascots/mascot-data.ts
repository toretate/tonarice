import type MascotAsset from "./mascot-asset";
import type { MascotSlotRigRef } from "./slot-rig-types";

/**
 * =========================
 * マスコットAI設定 (Type Definition)
 * =========================
 */
interface MascotAiConfig {
    chat: {
        engine: string;
        model: string;
        temperature: number;
    };
    voice: {
        engine?: string;
        speaker_id?: number;
        style?: string;
        irodori_voice?: string;
        irodori_model?: string;
        irodori_lora?: string;
        irodori_speed?: number;
        irodori_caption?: string;
    };
    /** TTS読み上げ用の個別読み辞書（英語表記→カタカナ読み） */
    ttsDictionary?: Record<string, string>;
};

/**
 * =========================
 * マスコットデータ (Type Definition)
 * =========================
 */
export default interface MascotData {
    /** マスコットID */
    id: string;

    /** マスコット名 */
    name: string;

    /** マスコットアバター */
    avatar: string;

    /** マスコットプロフィール */
    profile: string;

    /** 現在のコスチュームID */
    currentOutfitId?: string;

    /** 現在のポーズID */
    currentPoseId?: string;

    /** 通常時（待機時）に使用する既定の表情ID */
    defaultExpressionId?: string;

    /** レガシー単一リグ向けの SlotAttachmentRig 参照情報 */
    slotRig?: MascotSlotRigRef;

    /** マスコットAI設定 */
    aiConfig: MascotAiConfig;

    /** マスコットアセット */
    assets: {
        /** コスチュームアセット */
        outfits: MascotAsset[];

        /** 表情アセット */
        expressions: MascotAsset[];

        /** ポーズアセット */
        poses: MascotAsset[];
    };
}
