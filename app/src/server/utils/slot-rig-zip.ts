/**
 * Tonarice 本体サーバー向け SlotAttachmentRig ZIP パッケージ検証・展開ユーティリティ。
 * Node 標準の node:zlib のみを使用し、Zip Slip / Zip Bomb / PNG マジックバイト / 参照整合性検証を行う。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createError } from 'h3';
import {
    atomicWriteFileSync,
    isPngBuffer,
    readSlotRigPayload,
    resolveUserSlotRigPaths,
    syncMascotConfigSlotRig,
    validateSlotRigManifest,
} from './mascot-studio-service';

export const MAX_SLOT_RIG_ZIP_BYTES = 120 * 1024 * 1024;
export const MAX_SLOT_RIG_ZIP_ENTRIES = 128;
export const MAX_SLOT_RIG_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_SLOT_RIG_ZIP_TOTAL_BYTES = 200 * 1024 * 1024;
export const MAX_SLOT_RIG_ZIP_COMPRESSION_RATIO = 100;

export interface ZipInputEntry {
    name: string;
    data: Buffer;
    compress?: boolean;
}

export interface ValidatedSlotRigZip {
    manifest: Record<string, unknown>;
    sheetFiles: Map<string, Buffer>;
}

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

/** Buffer の CRC-32 チェックサムを算出する。 */
export function computeZipCrc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC32_TABLE[(crc ^ (buffer[i] ?? 0)) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** ZIP 内エントリ相対パスを検証・正規化する（Zip Slip 対策）。 */
export function validateSlotRigZipPath(rawName: string): string {
    const name = String(rawName || '');
    if (!name || name.length > 180) {
        throw createError({ statusCode: 400, message: `ZIP エントリ名が不正です: ${name}` });
    }
    if (
        name.includes('\0')
        || name.includes('\\')
        || name.startsWith('/')
        || /^[a-zA-Z]:/.test(name)
    ) {
        throw createError({ statusCode: 400, message: `許可されていない ZIP エントリパスです: ${name}` });
    }
    const segments = name.split('/');
    for (const seg of segments) {
        if (!seg || seg === '.' || seg === '..') {
            throw createError({ statusCode: 400, message: `ZIP エントリに危険なパス要素が含まれています: ${name}` });
        }
    }
    return segments.join('/');
}

/** テスト・配布向けに標準 PKZIP バイナリを構築する。 */
export function buildSlotRigZipFromEntries(entries: ZipInputEntry[]): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const cleanName = validateSlotRigZipPath(entry.name);
        const nameBuf = Buffer.from(cleanName, 'utf8');
        const rawBuf = entry.data;
        const crc = computeZipCrc32(rawBuf);

        const shouldCompress = entry.compress === true && rawBuf.length > 64;
        const method = shouldCompress ? 8 : 0;
        const payloadBuf = shouldCompress ? zlib.deflateRawSync(rawBuf, { level: 6 }) : rawBuf;

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0x0800, 6);
        localHeader.writeUInt16LE(method, 8);
        localHeader.writeUInt16LE(0, 10);
        localHeader.writeUInt16LE(0, 12);
        localHeader.writeUInt32LE(crc, 14);
        localHeader.writeUInt32LE(payloadBuf.length, 18);
        localHeader.writeUInt32LE(rawBuf.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);
        localParts.push(localHeader, nameBuf, payloadBuf);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0x0800, 8);
        centralHeader.writeUInt16LE(method, 10);
        centralHeader.writeUInt16LE(0, 12);
        centralHeader.writeUInt16LE(0, 14);
        centralHeader.writeUInt32LE(crc, 16);
        centralHeader.writeUInt32LE(payloadBuf.length, 20);
        centralHeader.writeUInt32LE(rawBuf.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);
        centralParts.push(centralHeader, nameBuf);

        offset += localHeader.length + nameBuf.length + payloadBuf.length;
    }

    const centralDirBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDirBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/** ZIP バイナリを解析・検証してファイルマップを返す（Zip Slip / Zip Bomb / CRC32 検証付き）。 */
export function parseSlotRigZipEntries(zipBuffer: Buffer): Map<string, Buffer> {
    if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
        throw createError({ statusCode: 400, message: '有効な ZIP ファイルではありません。' });
    }
    if (zipBuffer.length > MAX_SLOT_RIG_ZIP_BYTES) {
        throw createError({ statusCode: 413, message: 'ZIP ファイルサイズが上限を超えています。' });
    }

    const minEocdPos = Math.max(0, zipBuffer.length - 22 - 65535);
    let eocdPos = -1;
    for (let pos = zipBuffer.length - 22; pos >= minEocdPos; pos--) {
        if (zipBuffer.readUInt32LE(pos) === 0x06054b50) {
            eocdPos = pos;
            break;
        }
    }
    if (eocdPos < 0) {
        throw createError({ statusCode: 400, message: 'ZIP ヘッダ（EOCD）が見つかりません。' });
    }

    const totalEntries = zipBuffer.readUInt16LE(eocdPos + 10);
    const centralDirSize = zipBuffer.readUInt32LE(eocdPos + 12);
    const centralDirOffset = zipBuffer.readUInt32LE(eocdPos + 16);

    if (totalEntries === 0 || totalEntries > MAX_SLOT_RIG_ZIP_ENTRIES) {
        throw createError({ statusCode: 400, message: `ZIP 内のエントリ数が許可範囲外です (${totalEntries} 件)。` });
    }
    if (centralDirOffset + centralDirSize > eocdPos) {
        throw createError({ statusCode: 400, message: 'ZIP の Central Directory 範囲が不正です。' });
    }

    const result = new Map<string, Buffer>();
    let cursor = centralDirOffset;
    let totalUncompressedBytes = 0;

    for (let i = 0; i < totalEntries; i++) {
        if (cursor + 46 > centralDirOffset + centralDirSize) {
            throw createError({ statusCode: 400, message: 'ZIP の Central Directory が破損しています。' });
        }
        if (zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
            throw createError({ statusCode: 400, message: 'ZIP の Central Directory 署名が不正です。' });
        }

        const flags = zipBuffer.readUInt16LE(cursor + 8);
        const method = zipBuffer.readUInt16LE(cursor + 10);
        const expectedCrc = zipBuffer.readUInt32LE(cursor + 16);
        const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
        const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
        const nameLen = zipBuffer.readUInt16LE(cursor + 28);
        const extraLen = zipBuffer.readUInt16LE(cursor + 30);
        const commentLen = zipBuffer.readUInt16LE(cursor + 32);
        const localOffset = zipBuffer.readUInt32LE(cursor + 42);

        if ((flags & 0x0001) !== 0) {
            throw createError({ statusCode: 400, message: '暗号化された ZIP ファイルは取り込めません。' });
        }

        const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
        cursor += 46 + nameLen + extraLen + commentLen;

        if (rawName.endsWith('/')) {
            const trimmedDir = rawName.slice(0, -1);
            if (trimmedDir) validateSlotRigZipPath(trimmedDir);
            continue;
        }

        const cleanName = validateSlotRigZipPath(rawName);
        if (result.has(cleanName)) {
            throw createError({ statusCode: 400, message: `ZIP 内に重複するエントリがあります: ${cleanName}` });
        }
        if (uncompressedSize > MAX_SLOT_RIG_ZIP_ENTRY_BYTES) {
            throw createError({ statusCode: 413, message: `ZIP 内ファイルサイズが上限を超えています: ${cleanName}` });
        }
        totalUncompressedBytes += uncompressedSize;
        if (totalUncompressedBytes > MAX_SLOT_RIG_ZIP_TOTAL_BYTES) {
            throw createError({ statusCode: 413, message: 'ZIP 展開後の合計サイズが上限を超えています（Zip Bomb 対策）。' });
        }
        if (
            uncompressedSize > 1024 * 1024
            && uncompressedSize / Math.max(1, compressedSize) > MAX_SLOT_RIG_ZIP_COMPRESSION_RATIO
        ) {
            throw createError({ statusCode: 400, message: `ZIP の圧縮率が異常なため拒否しました: ${cleanName}` });
        }

        if (localOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localOffset) !== 0x04034b50) {
            throw createError({ statusCode: 400, message: `ZIP ローカルヘッダが破損しています: ${cleanName}` });
        }
        const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
        const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > zipBuffer.length) {
            throw createError({ statusCode: 400, message: `ZIP データ本体が破損しています: ${cleanName}` });
        }

        const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
        let contentBuf: Buffer;
        if (method === 0) {
            contentBuf = Buffer.from(compressedSlice);
        } else if (method === 8) {
            try {
                contentBuf = zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_SLOT_RIG_ZIP_ENTRY_BYTES });
            } catch {
                throw createError({ statusCode: 400, message: `ZIP エントリの展開に失敗しました: ${cleanName}` });
            }
        } else {
            throw createError({ statusCode: 400, message: `未対応の ZIP 圧縮方式 (${method}) です: ${cleanName}` });
        }

        if (contentBuf.length !== uncompressedSize) {
            throw createError({ statusCode: 400, message: `ZIP 展開サイズが不整合です: ${cleanName}` });
        }
        if (computeZipCrc32(contentBuf) !== expectedCrc) {
            throw createError({ statusCode: 400, message: `ZIP の CRC-32 検証に失敗しました: ${cleanName}` });
        }
        result.set(cleanName, contentBuf);
    }

    return result;
}

/** マニフェストが参照する全シート画像相対パス（.png）を収集・検証する。 */
export function collectSlotRigSheetRelativePaths(manifest: Record<string, unknown>): string[] {
    const refs = new Set<string>();

    const addRef = (rawPath: unknown) => {
        if (typeof rawPath !== 'string' || !rawPath.trim()) return;
        const clean = validateSlotRigZipPath(rawPath.trim());
        if (!clean.toLowerCase().endsWith('.png')) {
            throw createError({ statusCode: 400, message: `シート画像は PNG 形式で指定してください: ${clean}` });
        }
        refs.add(clean);
    };

    addRef(typeof manifest.sheetImage === 'string' && manifest.sheetImage.trim() ? manifest.sheetImage : 'character_sheet.png');

    const sheets = manifest.sheets;
    if (sheets && typeof sheets === 'object' && !Array.isArray(sheets)) {
        for (const entry of Object.values(sheets as Record<string, unknown>)) {
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                addRef((entry as Record<string, unknown>).image);
            }
        }
    }

    const actions = manifest.actions;
    if (actions && typeof actions === 'object' && !Array.isArray(actions)) {
        for (const act of Object.values(actions as Record<string, unknown>)) {
            if (!act || typeof act !== 'object' || Array.isArray(act)) continue;
            const seq = (act as Record<string, unknown>).sequence;
            if (seq && typeof seq === 'object' && !Array.isArray(seq)) {
                addRef((seq as Record<string, unknown>).sheetImage);
            }
        }
    }

    return [...refs];
}

/** アップロードされた SlotAttachmentRig ZIP を検証・展開してマニフェストと PNG マップを返す。 */
export function parseAndValidateSlotRigZip(zipBuffer: Buffer): ValidatedSlotRigZip {
    const rawEntries = parseSlotRigZipEntries(zipBuffer);
    const manifestBuf = rawEntries.get('slot_rig.json');
    if (!manifestBuf) {
        throw createError({ statusCode: 400, message: 'ZIP ルートに slot_rig.json が見つかりません。' });
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(manifestBuf.toString('utf8'));
    } catch {
        throw createError({ statusCode: 400, message: 'ZIP 内の slot_rig.json が有効な JSON ではありません。' });
    }
    const manifest = validateSlotRigManifest(parsed);

    for (const entryName of rawEntries.keys()) {
        if (entryName === 'slot_rig.json') continue;
        if (!entryName.toLowerCase().endsWith('.png')) {
            throw createError({ statusCode: 400, message: `許可されていないファイル形式が含まれています: ${entryName}` });
        }
    }

    const requiredSheets = collectSlotRigSheetRelativePaths(manifest);
    const sheetFiles = new Map<string, Buffer>();
    for (const relPath of requiredSheets) {
        const pngBuf = rawEntries.get(relPath);
        if (!pngBuf) {
            throw createError({
                statusCode: 400,
                message: `slot_rig.json が参照するシート画像が ZIP 内に見つかりません: ${relPath}`,
            });
        }
        if (!isPngBuffer(pngBuf)) {
            throw createError({
                statusCode: 400,
                message: `ZIP 内のシート画像が有効な PNG ではありません: ${relPath}`,
            });
        }
        sheetFiles.set(relPath, pngBuf);
    }

    return { manifest, sheetFiles };
}

/**
 * 検証済み SlotAttachmentRig ZIP を一時ステージング展開→対象 slot_rig/ へ反映・旧シート掃除→mascot_config.json 同期する。
 */
export function importSlotRigZipForUser(
    userId: string,
    mascotId: string,
    zipBuffer: Buffer,
    outfitId?: string,
) {
    const paths = resolveUserSlotRigPaths(userId, mascotId, outfitId);
    if (!fs.existsSync(paths.mascotConfigPath)) {
        throw createError({ statusCode: 404, message: '指定したマスコットが見つかりません。' });
    }

    // 衣装指定がある場合は、展開前に衣装 ID の存在を確認する
    if (paths.outfitId) {
        const config = JSON.parse(fs.readFileSync(paths.mascotConfigPath, 'utf8')) as {
            assets?: { outfits?: Array<{ id?: string }> };
        };
        const exists = Array.isArray(config.assets?.outfits)
            && config.assets.outfits.some((o) => o && o.id === paths.outfitId);
        if (!exists) {
            throw createError({ statusCode: 404, message: `指定した衣装が見つかりません: ${paths.outfitId}` });
        }
    }

    const { manifest, sheetFiles } = parseAndValidateSlotRigZip(zipBuffer);
    const normalizedManifest: Record<string, unknown> = {
        ...manifest,
        format: String(manifest.format || 'tonarice_slot_rig_v1'),
        sheetImage: String(manifest.sheetImage || 'character_sheet.png'),
        ...(paths.outfitId ? { outfitId: paths.outfitId } : {}),
    };

    fs.mkdirSync(paths.rigDir, { recursive: true });
    const stagingDir = path.join(paths.rigDir, `.import_staging_${crypto.randomUUID()}`);
    try {
        fs.mkdirSync(stagingDir, { recursive: true });
        for (const [relPath, pngBuf] of sheetFiles.entries()) {
            const stagedFile = path.resolve(stagingDir, relPath);
            const relCheck = path.relative(stagingDir, stagedFile);
            if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
                throw createError({ statusCode: 400, message: `不正な展開パスです: ${relPath}` });
            }
            fs.mkdirSync(path.dirname(stagedFile), { recursive: true });
            fs.writeFileSync(stagedFile, pngBuf);
        }
        fs.writeFileSync(
            path.join(stagingDir, 'slot_rig.json'),
            JSON.stringify(normalizedManifest, null, 4),
            'utf8',
        );

        const keepRelSet = new Set(sheetFiles.keys());
        for (const [relPath, pngBuf] of sheetFiles.entries()) {
            const targetFile = path.resolve(paths.rigDir, relPath);
            const relCheck = path.relative(paths.rigDir, targetFile);
            if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
                throw createError({ statusCode: 400, message: `不正な保存先パスです: ${relPath}` });
            }
            atomicWriteFileSync(targetFile, pngBuf);
        }
        atomicWriteFileSync(paths.manifestPath, JSON.stringify(normalizedManifest, null, 4));

        // 旧構成で残っていた未参照シート PNG をクリーンアップする
        for (const entry of fs.readdirSync(paths.rigDir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.toLowerCase().endsWith('.png') && !keepRelSet.has(entry.name)) {
                if (entry.name !== 'orig_standing.png') {
                    fs.rmSync(path.join(paths.rigDir, entry.name), { force: true });
                }
            }
        }
        const actionsDir = path.join(paths.rigDir, 'actions');
        if (fs.existsSync(actionsDir)) {
            for (const entry of fs.readdirSync(actionsDir, { withFileTypes: true })) {
                const rel = `actions/${entry.name}`;
                if (entry.isFile() && entry.name.toLowerCase().endsWith('.png') && !keepRelSet.has(rel)) {
                    fs.rmSync(path.join(actionsDir, entry.name), { force: true });
                }
            }
        }
        fs.rmSync(path.join(paths.rigDir, 'parts'), { recursive: true, force: true });

        const slotRig = syncMascotConfigSlotRig(userId, mascotId, normalizedManifest, paths.outfitId);
        return {
            ...readSlotRigPayload(userId, mascotId, paths.outfitId),
            slotRig,
            importedSheets: [...sheetFiles.keys()],
        };
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
}
