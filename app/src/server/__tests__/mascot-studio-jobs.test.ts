import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({
    root: '',
    appRoot: '',
}));

vi.mock('../utils/paths', () => ({
    APP_ROOT: testState.appRoot,
    PYTHON_DIR: 'C:/mock-python',
    resolveMascotPath: (requestPath: string) =>
        path.join(testState.root, requestPath.replace(/^\/mascots\/users\//, '')),
}));

vi.mock('h3', async (importOriginal) => ({
    ...(await importOriginal<typeof import('h3')>()),
    defineEventHandler: (handler: unknown) => handler,
    readBody: vi.fn(async (event: { body?: unknown }) => event.body),
    getRouterParam: vi.fn((event: { params?: Record<string, string> }, name: string) => event.params?.[name]),
    setResponseStatus: vi.fn(),
}));

import handleCancelJob from '../api/mascot-studio/jobs/[jobId].delete';
import handleGetJob from '../api/mascot-studio/jobs/[jobId].get';
import handlePostJob from '../api/mascot-studio/jobs.post';
import {
    clearStudioJobsForTest,
    setStudioJobRunnerForTest,
} from '../utils/mascot-studio-jobs';

const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==',
    'base64',
);

function setupUserMascot(userId: string, mascotId: string, withExistingRig = true): string {
    const mascotDir = path.join(testState.root, userId, mascotId);
    mkdirSync(path.join(mascotDir, 'outfits'), { recursive: true });
    writeFileSync(path.join(mascotDir, 'outfits', 'o1.png'), png);
    writeFileSync(
        path.join(mascotDir, 'mascot_config.json'),
        JSON.stringify({
            id: mascotId,
            name: 'テストキャラ',
            currentOutfitId: 'o1',
            assets: {
                outfits: [{ id: 'o1', path: `/mascots/users/${userId}/${mascotId}/outfits/o1.png` }],
                expressions: [],
                poses: [],
            },
        }),
        'utf8',
    );
    if (withExistingRig) {
        const rigDir = path.join(mascotDir, 'slot_rig');
        mkdirSync(rigDir, { recursive: true });
        writeFileSync(
            path.join(rigDir, 'slot_rig.json'),
            JSON.stringify({
                schemaVersion: 1,
                format: 'tonarice_slot_rig_v1',
                sheetImage: 'character_sheet.png',
                sheetSize: { width: 512, height: 512 },
                canvas: { width: 1024, height: 1280 },
                emotions: {},
                actions: {},
                regions: {},
            }),
            'utf8',
        );
        writeFileSync(path.join(rigDir, 'character_sheet.png'), png);
    }
    return mascotDir;
}

describe('Mascot Studio Async AI Jobs API', () => {
    beforeEach(() => {
        testState.root = mkdtempSync(path.join(os.tmpdir(), 'tonarice-studio-jobs-'));
        clearStudioJobsForTest();
        setStudioJobRunnerForTest(null);
    });

    afterEach(() => {
        clearStudioJobsForTest();
        setStudioJobRunnerForTest(null);
        rmSync(testState.root, { recursive: true, force: true });
    });

    it('jobs_未認証や不正パラメータを拒否する', async () => {
        await expect(
            handlePostJob({ context: {}, body: { mascotId: 'm1', kind: 'generate-base' } } as never),
        ).rejects.toMatchObject({ statusCode: 401 });

        setupUserMascot('u1', 'm1');
        await expect(
            handlePostJob({
                context: { user: { id: 'u1' } },
                body: { mascotId: 'm1', kind: 'invalid-kind' },
            } as never),
        ).rejects.toMatchObject({ statusCode: 400 });

        await expect(
            handlePostJob({
                context: { user: { id: 'u1' } },
                body: { mascotId: 'm1', kind: 'generate-emotion', emotionId: '../bad' },
            } as never),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('jobs_保存済み画像の再抽出を受け付け不正な感情IDを拒否する', async () => {
        const mascotDir = setupUserMascot('u1', 'm1');
        const rigDir = path.join(mascotDir, 'slot_rig');
        const post = (extra: Record<string, unknown>) => handlePostJob({
            context: { user: { id: 'u1' } },
            body: { mascotId: 'm1', kind: 'reextract-emotions', ...extra },
        } as never);
        const received: string[][] = [];
        setStudioJobRunnerForTest((args) => {
            received.push(args);
            return { cancel: vi.fn() };
        });

        await expect(post({ emotionId: '../bad' })).rejects.toMatchObject({ statusCode: 400 });
        await expect(post({ emotionId: 12 })).rejects.toMatchObject({ statusCode: 400 });
        await expect(post({ emotionIds: ['normal', '../bad'] })).rejects.toMatchObject({ statusCode: 400 });
        setupUserMascot('u1', 'no-rig', false);
        await expect(post({ mascotId: 'no-rig' })).rejects.toMatchObject({ statusCode: 404 });
        expect(received).toHaveLength(0);

        const started = await post({ emotionIds: ['normal', 'amusement'] });
        expect(started.job.kind).toBe('reextract-emotions');
        expect(received[0]).toEqual([
            'reextract-emotions', '--rig-dir', rigDir, '--emotion', 'normal', '--emotion', 'amusement',
        ]);
    });

    it('jobs_非同期ジョブの進捗更新と完了時リグ取得を返し所有者以外を拒否する', async () => {
        setupUserMascot('u1', 'm1', false);

        let capturedCallbacks: Parameters<NonNullable<Parameters<typeof setStudioJobRunnerForTest>[0]>>[1] | null = null;
        let capturedArgs: string[] = [];
        setStudioJobRunnerForTest((args, cb) => {
            capturedArgs = args;
            capturedCallbacks = cb;
            return { cancel: vi.fn() };
        });

        const started = await handlePostJob({
            context: { user: { id: 'u1' } },
            body: { mascotId: 'm1', kind: 'generate-base', provider: 'local', style: 'auto' },
        } as never);
        expect(started.success).toBe(true);
        expect(started.job.status).toBe('running');
        expect(capturedArgs).toContain('generate-base');

        // 他ユーザーからの参照・キャンセルは 404 で拒否
        await expect(
            handleGetJob({ context: { user: { id: 'u2' } }, params: { jobId: started.job.id } } as never),
        ).rejects.toMatchObject({ statusCode: 404 });

        // 同一マスコットへの二重起動は 409 で拒否
        await expect(
            handlePostJob({
                context: { user: { id: 'u1' } },
                body: { mascotId: 'm1', kind: 'generate-base', provider: 'local' },
            } as never),
        ).rejects.toMatchObject({ statusCode: 409 });

        // 進捗更新と成功完了を模擬
        capturedCallbacks!.onProgress('CRT 画面を抽出しています…');
        const rigDir = path.join(testState.root, 'u1', 'm1', 'slot_rig');
        mkdirSync(rigDir, { recursive: true });
        writeFileSync(
            path.join(rigDir, 'slot_rig.json'),
            JSON.stringify({ schemaVersion: 1, format: 'tonarice_slot_rig_v1', sheetImage: 'character_sheet.png', regions: {} }),
            'utf8',
        );
        writeFileSync(path.join(rigDir, 'character_sheet.png'), png);
        capturedCallbacks!.onComplete(0, JSON.stringify({ success: true }), '');

        const doneRes = await handleGetJob({
            context: { user: { id: 'u1' } },
            params: { jobId: started.job.id },
        } as never);
        expect(doneRes.job.status).toBe('succeeded');
        expect(doneRes.job.result?.exists).toBe(true);
    });

    it('jobs_失敗時にAPIキーをマスクしDELETEで実行中ジョブをキャンセルできる', async () => {
        setupUserMascot('u1', 'm2', true);

        let cbFail: Parameters<NonNullable<Parameters<typeof setStudioJobRunnerForTest>[0]>>[1] | null = null;
        const cancelSpy = vi.fn();
        setStudioJobRunnerForTest((_args, cb) => {
            cbFail = cb;
            return { cancel: cancelSpy };
        });

        const jobA = await handlePostJob({
            context: { user: { id: 'u1' } },
            body: { mascotId: 'm2', kind: 'generate-emotion', emotionId: 'joy', provider: 'local' },
        } as never);

        cbFail!.onComplete(
            1,
            JSON.stringify({ success: false, message: 'Error with key AIzaSySecretKey1234567890 and sk-abcdef1234567890' }),
            '',
        );
        const failedRes = await handleGetJob({
            context: { user: { id: 'u1' } },
            params: { jobId: jobA.job.id },
        } as never);
        expect(failedRes.job.status).toBe('failed');
        expect(failedRes.job.error).not.toContain('AIzaSySecretKey1234567890');
        expect(failedRes.job.error).not.toContain('sk-abcdef1234567890');
        expect(failedRes.job.error).toContain('[REDACTED]');

        // 2 つ目のジョブをキャンセル（子プロセス終了までは 409 排他を維持し、終了後に解除されること）
        let cbCancel: Parameters<NonNullable<Parameters<typeof setStudioJobRunnerForTest>[0]>>[1] | null = null;
        setStudioJobRunnerForTest((_args, cb) => {
            cbCancel = cb;
            return { cancel: cancelSpy };
        });
        const jobB = await handlePostJob({
            context: { user: { id: 'u1' } },
            body: { mascotId: 'm2', kind: 'generate-action', actionId: 'wave', provider: 'local' },
        } as never);
        const canceledRes = await handleCancelJob({
            context: { user: { id: 'u1' } },
            params: { jobId: jobB.job.id },
        } as never);
        expect(cancelSpy).toHaveBeenCalledTimes(1);
        expect(canceledRes.job.status).toBe('cancelled');

        await expect(
            handlePostJob({
                context: { user: { id: 'u1' } },
                body: { mascotId: 'm2', kind: 'generate-action', actionId: 'wave', provider: 'local' },
            } as never),
        ).rejects.toMatchObject({ statusCode: 409 });

        cbCancel!.onComplete(1, '', '');
        const jobC = await handlePostJob({
            context: { user: { id: 'u1' } },
            body: { mascotId: 'm2', kind: 'generate-action', actionId: 'wave', provider: 'local' },
        } as never);
        expect(jobC.job.status).toBe('running');
    });
});
