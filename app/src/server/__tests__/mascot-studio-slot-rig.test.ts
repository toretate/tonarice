import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({
    root: '',
    cliMock: vi.fn(),
}));

vi.mock('../utils/paths', () => ({
    PYTHON_DIR: 'C:/mock-python',
    resolveMascotPath: (requestPath: string) =>
        path.join(testState.root, requestPath.replace(/^\/mascots\/users\//, '')),
}));

vi.mock('../utils/mascot-studio-service', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/mascot-studio-service')>();
    return {
        ...actual,
        runSlotStudioCli: (...args: Parameters<typeof actual.runSlotStudioCli>) => testState.cliMock(...args),
    };
});

vi.mock('h3', async (importOriginal) => ({
    ...(await importOriginal<typeof import('h3')>()),
    defineEventHandler: (handler: unknown) => handler,
    getQuery: vi.fn((event: { query?: Record<string, unknown> }) => event.query ?? {}),
    readBody: vi.fn(async (event: { body?: unknown }) => event.body),
    readMultipartFormData: vi.fn(async (event: { parts?: unknown[] }) => event.parts ?? []),
    getHeader: vi.fn((event: { headers?: Record<string, string> }, name: string) =>
        event.headers?.[name.toLowerCase()],
    ),
}));

import handleInitRig from '../api/mascot-studio/init-rig.post';
import handleResynthesizeMouth from '../api/mascot-studio/resynthesize-mouth.post';
import handleSlotPart from '../api/mascot-studio/slot-part.post';
import handleGetRig from '../api/mascot-studio/slot-rig.get';
import handlePutRig from '../api/mascot-studio/slot-rig.put';

const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==',
    'base64',
);

function createSampleManifest() {
    return {
        schemaVersion: 1,
        format: 'tonarice_slot_rig_v1',
        sheetImage: 'character_sheet.png',
        sheetSize: { width: 1024, height: 1024 },
        sheetScale: 1.0,
        canvas: { width: 1024, height: 1280 },
        lipSyncDefault: { includeClose: false, frames: ['open2', 'open'] },
        emotions: {
            normal: {
                label: '通常',
                eye_open: 'normal/eyeOpen',
                eye_close: 'common/eyeClose',
                mouth_close: 'common/mouthClose',
                mouth_open2: 'normal/mouthOpen2',
                mouth_open: 'normal/mouthOpen',
            },
        },
        actions: {
            idle: { label: '待機', baseRegion: 'base', mouthSet: 'auto' },
        },
        regions: {
            base: { sheet: { x: 2, y: 2, w: 100, h: 200 }, canvasPos: { x: 400, y: 200, w: 100, h: 200 } },
        },
    };
}

describe('Mascot Studio Slot Rig API', () => {
    beforeEach(() => {
        testState.root = mkdtempSync(path.join(os.tmpdir(), 'tonarice-slot-rig-api-'));
        testState.cliMock.mockReset();
    });

    afterEach(() => {
        rmSync(testState.root, { recursive: true, force: true });
    });

    it('各API_未認証ユーザーと不正なIDを拒否する', async () => {
        await expect(
            handleGetRig({ context: {}, query: { mascotId: 'mascot_1' } } as never),
        ).rejects.toMatchObject({ statusCode: 401 });

        await expect(
            handlePutRig({ context: {}, body: { mascotId: 'mascot_1', manifest: {} } } as never),
        ).rejects.toMatchObject({ statusCode: 401 });

        await expect(
            handleGetRig({ context: { user: { id: 'u1' } }, query: { mascotId: '../evil' } } as never),
        ).rejects.toMatchObject({ statusCode: 400 });

        await expect(
            handleSlotPart({
                context: { user: { id: 'u1' } },
                parts: [
                    { name: 'mascotId', data: Buffer.from('m1') },
                    { name: 'regionName', data: Buffer.from('../escape') },
                    { name: 'image', type: 'image/png', data: png },
                ],
            } as never),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('slot-rig.get_未作成時はexists falseを返し保存後はマニフェストとsheet URLを返す', async () => {
        const emptyRes = await handleGetRig({
            context: { user: { id: 'user_a' } },
            query: { mascotId: 'mascot_a' },
        } as never);
        expect(emptyRes).toMatchObject({ success: true, exists: false, manifest: null });

        const rigDir = path.join(testState.root, 'user_a', 'mascot_a', 'slot_rig');
        mkdirSync(rigDir, { recursive: true });
        const manifest = createSampleManifest();
        writeFileSync(path.join(rigDir, 'slot_rig.json'), JSON.stringify(manifest), 'utf8');
        writeFileSync(path.join(rigDir, 'character_sheet.png'), png);

        const loadedRes = await handleGetRig({
            context: { user: { id: 'user_a' } },
            query: { mascotId: 'mascot_a' },
        } as never);
        expect(loadedRes.exists).toBe(true);
        expect(loadedRes.manifest).toEqual(manifest);
        expect(loadedRes.sheetImageUrl).toMatch(/^\/mascots\/users\/user_a\/mascot_a\/slot_rig\/character_sheet\.png\?v=/);
    });

    it('slot-rig.put_既存のmascot_configを破壊せずにslotRigメタデータを保存する', async () => {
        const mascotDir = path.join(testState.root, 'user_a', 'mascot_b');
        mkdirSync(mascotDir, { recursive: true });
        const originalConfig = {
            id: 'mascot_b',
            name: 'テストロボ',
            avatar: '/mascots/users/user_a/mascot_b/outfits/o1.png',
            assets: { outfits: [{ id: 'o1', path: '/mascots/users/user_a/mascot_b/outfits/o1.png' }], expressions: [], poses: [] },
        };
        writeFileSync(path.join(mascotDir, 'mascot_config.json'), JSON.stringify(originalConfig), 'utf8');

        const manifest = createSampleManifest();
        manifest.actions.idle.mouthSet = 'normal';
        const res = await handlePutRig({
            context: { user: { id: 'user_a' } },
            body: { mascotId: 'mascot_b', manifest },
        } as never);

        expect(res.success).toBe(true);
        const savedManifest = JSON.parse(readFileSync(path.join(mascotDir, 'slot_rig', 'slot_rig.json'), 'utf8'));
        expect(savedManifest.actions.idle.mouthSet).toBe('normal');

        const updatedConfig = JSON.parse(readFileSync(path.join(mascotDir, 'mascot_config.json'), 'utf8'));
        expect(updatedConfig.assets.outfits).toEqual(originalConfig.assets.outfits);
        expect(updatedConfig.slotRig).toMatchObject({
            format: 'tonarice_slot_rig_v1',
            manifestPath: expect.stringMatching(/^\/mascots\/users\/user_a\/mascot_b\/slot_rig\/slot_rig\.json\?v=/),
            sheetImagePath: expect.stringMatching(/^\/mascots\/users\/user_a\/mascot_b\/slot_rig\/character_sheet\.png\?v=/),
        });
    });

    it('init-rig_multipartバンドルを検証して原子的に保存でき不要ファイルを作らない', async () => {
        const mascotDir = path.join(testState.root, 'user_a', 'mascot_c');
        mkdirSync(mascotDir, { recursive: true });
        writeFileSync(
            path.join(mascotDir, 'mascot_config.json'),
            JSON.stringify({ id: 'mascot_c', name: 'C', assets: { outfits: [], expressions: [], poses: [] } }),
            'utf8',
        );

        const manifest = createSampleManifest();
        const res = await handleInitRig({
            context: { user: { id: 'user_a' } },
            headers: { 'content-type': 'multipart/form-data; boundary=test' },
            parts: [
                { name: 'mascotId', data: Buffer.from('mascot_c') },
                { name: 'manifest', data: Buffer.from(JSON.stringify(manifest)) },
                { name: 'sheetImage', type: 'image/png', data: png },
            ],
        } as never);

        expect(res.exists).toBe(true);
        const rigDir = path.join(mascotDir, 'slot_rig');
        expect(existsSync(path.join(rigDir, 'character_sheet.png'))).toBe(true);
        expect(readdirSync(rigDir).sort()).toEqual(['character_sheet.png', 'slot_rig.json']);
    });

    it('slot-partとresynthesize-mouth_CLIを呼び出して一時ファイルを残さない', async () => {
        const mascotDir = path.join(testState.root, 'user_a', 'mascot_d');
        const rigDir = path.join(mascotDir, 'slot_rig');
        mkdirSync(rigDir, { recursive: true });
        writeFileSync(
            path.join(mascotDir, 'mascot_config.json'),
            JSON.stringify({ id: 'mascot_d', name: 'D', assets: { outfits: [], expressions: [], poses: [] } }),
            'utf8',
        );
        writeFileSync(path.join(rigDir, 'slot_rig.json'), JSON.stringify(createSampleManifest()), 'utf8');
        writeFileSync(path.join(rigDir, 'character_sheet.png'), png);

        let seenTempPng = '';
        testState.cliMock.mockImplementationOnce(async (args: string[]) => {
            const imgIdx = args.indexOf('--image');
            seenTempPng = args[imgIdx + 1] ?? '';
            expect(existsSync(seenTempPng)).toBe(true);
            return { success: true, updatedRegions: ['joy/mouthOpen', 'joy/mouthOpen2'] };
        });

        const partRes = await handleSlotPart({
            context: { user: { id: 'user_a' } },
            parts: [
                { name: 'mascotId', data: Buffer.from('mascot_d') },
                { name: 'regionName', data: Buffer.from('joy/mouthOpen') },
                { name: 'emotionId', data: Buffer.from('joy') },
                { name: 'slotKind', data: Buffer.from('mouth_open') },
                { name: 'resynthesizeMouth', data: Buffer.from('true') },
                { name: 'image', type: 'image/png', data: png },
            ],
        } as never);

        expect(partRes.updatedRegions).toEqual(['joy/mouthOpen', 'joy/mouthOpen2']);
        expect(seenTempPng).not.toBe('');
        expect(existsSync(seenTempPng)).toBe(false);

        testState.cliMock.mockResolvedValueOnce({ success: true, updatedRegions: ['normal/mouthOpen2'] });
        const resynRes = await handleResynthesizeMouth({
            context: { user: { id: 'user_a' } },
            body: { mascotId: 'mascot_d', emotionId: 'normal', includeClose: true },
        } as never);
        expect(resynRes.updatedRegions).toEqual(['normal/mouthOpen2']);
    });
});
