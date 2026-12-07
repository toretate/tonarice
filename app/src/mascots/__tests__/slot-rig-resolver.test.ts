import { describe, it, expect } from 'vitest';
import {
    getSlotRigLipSyncFrames,
    normalizeSlotRigFaceRect,
    resolveActiveSlotRigRef,
    resolveSlotRigAction,
    resolveSlotRigEmotion,
    resolveSlotRigSheetEntries,
    resolveSlotRigSheetPath,
} from '../slot-rig-resolver';
import type { SlotRigManifest } from '../slot-rig-types';

describe('slot-rig-resolver.ts', () => {
    it('resolveActiveSlotRigRef_衣装固有のslotRigをルートslotRigより優先して返すこと', () => {
        const outfitRig = {
            format: 'tonarice_slot_rig_v1',
            manifestPath: '/mascots/users/u1/m1/outfits/o1/slot_rig/slot_rig.json',
        };
        const rootRig = {
            format: 'tonarice_slot_rig_v1',
            manifestPath: '/mascots/users/u1/m1/slot_rig/slot_rig.json',
        };

        const resolved = resolveActiveSlotRigRef(
            { id: 'm1', slotRig: rootRig },
            { id: 'o1', name: '衣装1', path: '/a.png', slotRig: outfitRig },
        );

        expect(resolved).toEqual(outfitRig);
    });

    it('resolveActiveSlotRigRef_衣装にslotRigが無い場合はルートslotRigへフォールバックすること', () => {
        const rootRig = {
            format: 'tonarice_slot_rig_v1',
            manifestPath: '/mascots/users/u1/m1/slot_rig/slot_rig.json',
        };

        const resolved = resolveActiveSlotRigRef(
            { id: 'm1', slotRig: rootRig },
            { id: 'o1', name: '衣装1', path: '/a.png' },
        );

        expect(resolved).toEqual(rootRig);
        expect(resolveActiveSlotRigRef({ id: 'm1' }, { id: 'o1' })).toBeNull();
    });

    it('resolveSlotRigSheetPath_sheetImagePath未指定時にmanifestPathのクエリを引き継いでシートURLを解決すること', () => {
        const resolved = resolveSlotRigSheetPath(
            { manifestPath: '/mascots/users/u1/m1/slot_rig/slot_rig.json?v=123' },
            { sheetImage: 'custom_sheet.png' },
        );
        expect(resolved).toBe('/mascots/users/u1/m1/slot_rig/custom_sheet.png?v=123');

        const defaultResolved = resolveSlotRigSheetPath(
            { manifestPath: '/mascots/users/u1/m1/slot_rig/slot_rig.json?v=456' },
            {},
        );
        expect(defaultResolved).toBe('/mascots/users/u1/m1/slot_rig/character_sheet.png?v=456');

        const explicit = resolveSlotRigSheetPath(
            {
                manifestPath: '/mascots/users/u1/m1/slot_rig/slot_rig.json?v=1',
                sheetImagePath: '/mascots/users/u1/m1/slot_rig/explicit.png?v=9',
            },
            { sheetImage: 'ignored.png' },
        );
        expect(explicit).toBe('/mascots/users/u1/m1/slot_rig/explicit.png?v=9');
    });

    it('normalizeSlotRigFaceRect_幅と高さの別名や不正値を正しく正規化すること', () => {
        expect(normalizeSlotRigFaceRect({ x: 10, y: 20, w: 100, h: 80 })).toEqual({
            x: 10,
            y: 20,
            width: 100,
            height: 80,
        });
        expect(normalizeSlotRigFaceRect({ x: 10, y: 20, width: 0, height: 80 })).toBeNull();
    });

    it('getSlotRigLipSyncFrames_includeClose設定とframes指定を正しく正規化すること', () => {
        expect(getSlotRigLipSyncFrames({ lipSyncDefault: { includeClose: false, frames: ['open2', 'open'] } }))
            .toEqual(['mouth_open2', 'mouth_open']);
        expect(getSlotRigLipSyncFrames({ lipSyncDefault: { includeClose: true, frames: ['open2', 'open'] } }))
            .toEqual(['mouth_close', 'mouth_open2', 'mouth_open']);
        expect(getSlotRigLipSyncFrames({})).toEqual(['mouth_open2', 'mouth_open']);
    });

    it('resolveSlotRigAction_指定アクション優先とidleフォールバックが動作すること', () => {
        const manifest: SlotRigManifest = {
            actions: {
                idle: { label: '待機', baseRegion: 'base' },
                cheer: { label: '喜びバンザイ', baseRegion: 'actions/cheer/base' },
            },
        };

        expect(resolveSlotRigAction(manifest, 'cheer').actionId).toBe('cheer');
        expect(resolveSlotRigAction(manifest, 'unknown').actionId).toBe('idle');
        expect(resolveSlotRigAction({ actions: { sit: { baseRegion: 'actions/sit/base' } } }, 'unknown').actionId)
            .toBe('sit');
        expect(resolveSlotRigAction({}, 'unknown')).toEqual({
            actionId: 'idle',
            action: { baseRegion: 'base' },
        });
    });

    it('resolveSlotRigEmotion_28感情の直接一致と簡易感情エイリアスを解決すること', () => {
        const manifest: SlotRigManifest = {
            emotions: {
                normal: {
                    label: '通常',
                    eye_open: 'normal/eyeOpen',
                    eye_close: 'common/eyeClose',
                    mouth_close: 'common/mouthClose',
                    mouth_open2: 'normal/mouthOpen2',
                    mouth_open: 'normal/mouthOpen',
                    face_tint: 'normal/faceTint',
                },
                joy: {
                    label: '喜び',
                    eye_open: 'joy/eyeOpen',
                    eye_close: 'common/eyeClose',
                    mouth_close: 'common/mouthClose',
                    mouth_open2: 'joy/mouthOpen2',
                    mouth_open: 'joy/mouthOpen',
                    face_tint: 'joy/faceTint',
                },
                sadness: {
                    label: '悲しみ',
                    eye_open: 'sadness/eyeOpen',
                    eye_close: 'common/eyeClose',
                    mouth_close: 'sadness/mouthClose',
                    mouth_open2: 'sadness/mouthOpen2',
                    mouth_open: 'sadness/mouthOpen',
                },
            },
        };

        expect(resolveSlotRigEmotion(manifest, null, 'joy').emotionId).toBe('joy');
        expect(resolveSlotRigEmotion(manifest, null, 'happy').emotionId).toBe('joy');
        expect(resolveSlotRigEmotion(manifest, null, 'sad').emotionId).toBe('sadness');
        expect(resolveSlotRigEmotion(manifest, null, 'neutral').emotionId).toBe('normal');
    });

    it('resolveSlotRigEmotion_アクション専用表情のoverride_onlyとinherit部分補完が仕様通りであること', () => {
        const manifest: SlotRigManifest = {
            emotions: {
                normal: {
                    eye_open: 'normal/eyeOpen',
                    eye_close: 'common/eyeClose',
                    mouth_close: 'common/mouthClose',
                    mouth_open2: 'normal/mouthOpen2',
                    mouth_open: 'normal/mouthOpen',
                    face_tint: 'normal/faceTint',
                },
                joy: {
                    eye_open: 'joy/eyeOpen',
                    eye_close: 'common/eyeClose',
                    mouth_close: 'common/mouthClose',
                    mouth_open2: 'joy/mouthOpen2',
                    mouth_open: 'joy/mouthOpen',
                    face_tint: 'joy/faceTint',
                },
            },
        };

        // inherit 時の部分上書き（mouth_open のみ上書き、他パーツはフォールバック補完）
        const inheritResolved = resolveSlotRigEmotion(
            manifest,
            {
                emotionMode: 'inherit',
                emotions: {
                    normal: {
                        eye_open: 'actions/side/emotions/normal/eyeOpen',
                    },
                    joy: {
                        mouth_open: 'actions/side/emotions/joy/mouthOpen',
                    },
                },
            },
            'joy',
        );
        expect(inheritResolved.emotionId).toBe('joy');
        expect(inheritResolved.emotion.mouth_open).toBe('actions/side/emotions/joy/mouthOpen');
        expect(inheritResolved.emotion.eye_open).toBe('actions/side/emotions/normal/eyeOpen');
        expect(inheritResolved.emotion.mouth_open2).toBe('joy/mouthOpen2');

        // override_only 時はアクション専用表情のみ使用し、衣装基本表情にはフォールバックしない
        const overrideOnlyResolved = resolveSlotRigEmotion(
            manifest,
            {
                emotionMode: 'override_only',
                emotions: {
                    normal: {
                        eye_open: 'actions/side/emotions/normal/eyeOpen',
                        mouth_close: 'actions/side/emotions/normal/mouthClose',
                    },
                },
            },
            'joy',
        );
        expect(overrideOnlyResolved.emotionId).toBe('normal');
        expect(overrideOnlyResolved.emotion.eye_open).toBe('actions/side/emotions/normal/eyeOpen');
        expect(overrideOnlyResolved.emotion.mouth_open).toBeUndefined();
    });

    it('resolveSlotRigSheetEntries_複数シートとsequenceシートのURLをクエリ維持で解決し危険パスを除外すること', () => {
        const entries = resolveSlotRigSheetEntries(
            { manifestPath: '/mascots/users/u1/m1/outfits/o1/slot_rig/slot_rig.json?v=123' },
            {
                sheetImage: 'character_sheet.png',
                sheets: {
                    main: { image: 'character_sheet.png' },
                    actions_0: { image: 'actions_sheet_0.png' },
                    evil: { image: '../secret.png' },
                },
                actions: {
                    spin: {
                        kind: 'sequence',
                        sequence: {
                            sheetId: 'spin',
                            sheetImage: 'actions/spin_sheet.png',
                            frames: [],
                        },
                    },
                },
            },
        );
        expect(entries).toEqual({
            main: '/mascots/users/u1/m1/outfits/o1/slot_rig/character_sheet.png?v=123',
            actions_0: '/mascots/users/u1/m1/outfits/o1/slot_rig/actions_sheet_0.png?v=123',
            spin: '/mascots/users/u1/m1/outfits/o1/slot_rig/actions/spin_sheet.png?v=123',
        });
    });
});
