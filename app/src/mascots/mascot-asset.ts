import type { MascotSlotRigRef } from './slot-rig-types';

export default interface MascotAsset {
    id: string;
    name: string;
    path: string;
    /** この衣装をベースに生成した顔なし画像 */
    nofacePath?: string;
    /** この衣装に紐づく表情アセット一覧 */
    expressions?: MascotAsset[];
    /** この衣装に紐づく SlotAttachmentRig 参照情報 */
    slotRig?: MascotSlotRigRef;
    offsetX?: number;
    offsetY?: number;
    scale?: number;
    rotation?: number;
}
