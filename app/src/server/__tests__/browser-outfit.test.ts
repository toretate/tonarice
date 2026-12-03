import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testStorage = vi.hoisted(() => ({ root: '' }));
vi.mock('../utils/paths', () => ({
    resolveMascotPath: (requestPath: string) => path.join(testStorage.root, requestPath.replace('/mascots/users/', ''))
}));
vi.mock('h3', async (importOriginal) => ({
    ...await importOriginal<typeof import('h3')>(),
    defineEventHandler: (handler: unknown) => handler,
    readMultipartFormData: vi.fn(async (event: { parts: unknown[] }) => event.parts)
}));

import handle from '../api/mascots/browser-outfit.post';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
const operationId = '4cd2411c-c42c-4e6f-91dc-4ad6b951c41d';

function save(parts: Record<string, string>, image = png, user = 'sample-user') {
    return handle({
        context: { user: user ? { id: user } : undefined },
        parts: [
            ...Object.entries({ operationId, ...parts }).map(([name, value]) => ({ name, data: Buffer.from(value) })),
            { name: 'image', type: 'image/png', data: image }
        ]
    } as never);
}

describe('ブラウザエディタの立ち絵保存', () => {
    beforeEach(() => { testStorage.root = mkdtempSync(path.join(os.tmpdir(), 'tonarice-browser-editor-')); });
    afterEach(() => { rmSync(testStorage.root, { recursive: true, force: true }); });

    it('立ち絵保存_新規データが既存の表示形式で保存され同じ操作の再送で重複しない', async () => {
        const first = await save({ name: 'テストキャラクター' });
        const second = await save({ name: 'テストキャラクター' });
        expect(second).toEqual(first);

        const directory = path.join(testStorage.root, 'sample-user', first.mascotId);
        const config = JSON.parse(readFileSync(path.join(directory, 'mascot_config.json'), 'utf8'));
        expect(config).toMatchObject({
            id: first.mascotId,
            name: 'テストキャラクター',
            avatar: first.path,
            currentOutfitId: first.outfitId,
            assets: { outfits: [{ id: first.outfitId, path: first.path }] }
        });
        expect(readdirSync(path.join(directory, 'outfits'))).toEqual([first.outfitId + '.png']);
        expect(readFileSync(path.join(directory, 'outfits', first.outfitId + '.png'))).toEqual(png);
    });

    it('立ち絵保存_既存データに追加して元の表情と音声設定を保持し古い編集を拒否する', async () => {
        const directory = path.join(testStorage.root, 'sample-user', 'mascot_existing');
        mkdirSync(directory, { recursive: true });
        const existing = {
            id: 'mascot_existing',
            name: '既存キャラクター',
            avatar: '/mascots/existing/cover.png',
            aiConfig: { voice: { speaker_id: 5 } },
            currentOutfitId: 'outfit_original',
            assets: {
                outfits: [{ id: 'outfit_original', path: '/mascots/existing/base.png' }],
                expressions: [{ id: 'expression_original' }],
                poses: []
            }
        };
        const configPath = path.join(directory, 'mascot_config.json');
        writeFileSync(configPath, JSON.stringify(existing), 'utf8');
        writeFileSync(path.join(directory, 'memory.md'), '既存の記憶', 'utf8');

        const params = {
            mascotId: existing.id,
            expectedOutfitId: existing.currentOutfitId,
            expectedOutfitPath: existing.assets.outfits[0].path
        };
        const result = await save(params);
        await expect(save({ ...params, operationId: 'b7d399d5-cd37-4ee5-ab32-1fedef0e2db4' }))
            .rejects.toMatchObject({ statusCode: 409 });

        const updated = JSON.parse(readFileSync(configPath, 'utf8'));
        expect(updated.currentOutfitId).toBe(result.outfitId);
        expect(updated.name).toBe(existing.name);
        expect(updated.avatar).toBe(existing.avatar);
        expect(updated.aiConfig).toEqual(existing.aiConfig);
        expect(updated.assets.expressions).toEqual(existing.assets.expressions);
        expect(updated.assets.outfits).toEqual([
            existing.assets.outfits[0],
            { id: result.outfitId, name: '新しい立ち絵', path: result.path }
        ]);
        expect(readFileSync(path.join(directory, 'memory.md'), 'utf8')).toBe('既存の記憶');
    });

    it('立ち絵保存_未認証・不正画像・他ユーザーのマスコットを拒否する', async () => {
        await expect(save({ name: 'テスト' }, png, '')).rejects.toMatchObject({ statusCode: 401 });
        await expect(save({ name: 'テスト' }, Buffer.from('invalid'))).rejects.toMatchObject({ statusCode: 400 });
        const saved = await save({ name: 'テスト' });
        await expect(save({ mascotId: saved.mascotId }, png, 'other-user')).rejects.toMatchObject({ statusCode: 404 });
    });
});
