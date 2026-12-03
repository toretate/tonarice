import fs from 'node:fs';
import path from 'node:path';
import { createError, defineEventHandler, readMultipartFormData } from 'h3';
import type MascotData from '../../../mascots/mascot-data';
import defaultMascot from '../../../mascots/default-mascot.json';
import { resolveMascotPath } from '../../utils/paths';

const identifier = /^[a-zA-Z0-9_-]+$/;
const operationIdentifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxImageBytes = 25 * 1024 * 1024;

function readMascot(configPath: string): MascotData | undefined {
    try {
        return JSON.parse(fs.readFileSync(configPath, 'utf8')) as MascotData;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

function publishOutfit(configPath: string, imagePath: string, bytes: Buffer, mascot: MascotData, operationId: string) {
    const stagedConfig = configPath + '.' + operationId + '.tmp';
    fs.mkdirSync(path.dirname(imagePath), { recursive: true });
    try {
        // 設定を書き換えるまで、表示側は公開済みの立ち絵を読み続ける。
        fs.writeFileSync(imagePath, bytes);
        fs.writeFileSync(stagedConfig, JSON.stringify(mascot, null, 4), 'utf8');
        fs.renameSync(stagedConfig, configPath);
    } catch (error) {
        fs.rmSync(stagedConfig, { force: true });
        fs.rmSync(imagePath, { force: true });
        throw error;
    }
}

export default defineEventHandler(async (event) => {
    const userId = event.context.user?.id;
    if (!userId) throw createError({ statusCode: 401, message: 'ログインしてください。' });

    const parts = await readMultipartFormData(event);
    const field = (name: string) => parts?.find((part) => part.name === name)?.data.toString('utf8') ?? '';
    const operationId = field('operationId');
    const existingId = field('mascotId');
    const name = field('name').trim();
    const image = parts?.find((part) => part.name === 'image');

    if (!operationIdentifier.test(operationId) || (existingId && !identifier.test(existingId))) {
        throw createError({ statusCode: 400, message: 'マスコットまたは保存操作の ID が無効です。' });
    }
    if (!existingId && (!name || name.length > 100)) {
        throw createError({ statusCode: 400, message: 'マスコット名は 1〜100 文字で指定してください。' });
    }
    if (!image || image.type !== 'image/png' || !image.data.subarray(0, 8).equals(pngSignature)) {
        throw createError({ statusCode: 400, message: '切り抜いた PNG 画像を指定してください。' });
    }
    if (image.data.length > maxImageBytes) {
        throw createError({ statusCode: 413, message: '画像は 25 MiB 以下にしてください。' });
    }

    const mascotId = existingId || 'mascot_' + operationId;
    const outfitId = 'outfit_' + operationId;
    const relativeRoot = '/mascots/users/' + userId + '/' + mascotId;
    const configPath = resolveMascotPath(relativeRoot + '/mascot_config.json');
    const current = readMascot(configPath);
    if (!current && existingId) {
        throw createError({ statusCode: 404, message: '指定したマスコットが見つかりません。' });
    }

    const outfits = current?.assets?.outfits ?? [];
    const saved = outfits.find((outfit) => outfit.id === outfitId);
    if (saved) {
        return { success: true, mascotId, outfitId, path: saved.path };
    }

    const active = outfits.find((outfit) => outfit.id === current?.currentOutfitId) ?? outfits[0];
    if (current && (
        (active?.id ?? '') !== field('expectedOutfitId') ||
        (active?.path ?? '') !== field('expectedOutfitPath')
    )) {
        throw createError({ statusCode: 409, message: '立ち絵が変更されています。一覧を更新して保存し直してください。' });
    }

    const relativeImage = relativeRoot + '/outfits/' + outfitId + '.png';
    const imagePath = relativeImage + '?v=' + operationId;
    const base = current ?? { ...defaultMascot, name, avatar: imagePath, assets: { outfits: [], expressions: [], poses: [] } };
    const mascot: MascotData = {
        ...base,
        id: mascotId,
        currentOutfitId: outfitId,
        assets: {
            ...base.assets,
            expressions: base.assets?.expressions ?? [],
            poses: base.assets?.poses ?? [],
            outfits: [...outfits, { id: outfitId, name: '新しい立ち絵', path: imagePath }]
        }
    };
    publishOutfit(configPath, resolveMascotPath(relativeImage), image.data, mascot, operationId);
    return { success: true, mascotId, outfitId, path: imagePath };
});
