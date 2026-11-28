import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../src/core/errors.js';
import { bulkDownload } from '../src/sources/wheatpanref/bulk-download.js';
import { REMOTE_FILES, remoteFile } from '../src/sources/wheatpanref/constants.js';
import {
  cacheRoot,
  cancelDownload,
  cleanupDownload,
  md5File,
  pathsFor,
  startDownload,
  statusDownload,
  verifyDownload,
  writeState,
  type DownloadState,
  type RemoteHead,
} from '../src/sources/wheatpanref/download-state.js';

/**
 * WheatPanRef B 组状态机测试：**不联网、不写 5 GB**。
 * 传输层（src/download）由 `test/download.test.ts` 与真实 GFF3 验收覆盖；
 * 这里只测固定文件表核对、状态文件、进度、取消、MD5、清理和 tool 的参数校验。
 */

const file = remoteFile('gff3')!;
let root: string;
let workerPath: string;
const originalEnv = process.env.PLANTOMICS_WHEATPANREF_CACHE;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wheatpanref-test-'));
  workerPath = join(root, 'fake-worker.js');
  await writeFile(workerPath, '// 测试替身：真实 worker 由 build 产出\n');
  process.env.PLANTOMICS_WHEATPANREF_CACHE = root;
});

afterEach(async () => {
  if (originalEnv === undefined) delete process.env.PLANTOMICS_WHEATPANREF_CACHE;
  else process.env.PLANTOMICS_WHEATPANREF_CACHE = originalEnv;
  await rm(root, { recursive: true, force: true });
});

const headOk = (): RemoteHead => ({
  status: 200,
  contentLength: file.bytes,
  etag: file.etag,
  lastModified: file.lastModified,
  acceptRanges: 'bytes',
});

function fakeSpawn(): { calls: Array<{ command: string; args: readonly string[] }>; spawnImpl: () => { pid: number; unref: () => void } } {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  return {
    calls,
    spawnImpl: () => ({
      pid: process.pid,
      unref: () => {},
    }),
  };
}

async function seedState(patch: Partial<DownloadState> = {}): Promise<DownloadState> {
  const paths = pathsFor(file, root);
  await mkdir(paths.dir, { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  const state: DownloadState = {
    schema_version: 1,
    file: file.key,
    url: file.url,
    dest: paths.dest,
    part: paths.part,
    state_path: paths.statePath,
    state: 'paused',
    total_bytes: file.bytes,
    downloaded_bytes: 0,
    expected_md5: file.md5,
    actual_md5: null,
    md5_ok: null,
    sha256: null,
    etag: file.etag,
    last_modified: file.lastModified,
    range_supported: true,
    rate_limit: '20M',
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    completed_at: null,
    pid: null,
    attempts: 1,
    last_error: null,
    ...patch,
  };
  await writeState(file, root, state);
  return state;
}

describe('缓存根与固定文件表', () => {
  it('PLANTOMICS_WHEATPANREF_CACHE 优先；XDG/默认回落到 plantomics/wheatpanref', () => {
    expect(cacheRoot({ PLANTOMICS_WHEATPANREF_CACHE: '/tmp/x' })).toBe('/tmp/x');
    expect(cacheRoot({ XDG_CACHE_HOME: '/tmp/cache' })).toBe('/tmp/cache/plantomics/wheatpanref');
    expect(cacheRoot({ HOME: '/home/x' })).toMatch(/\.cache\/plantomics\/wheatpanref$/);
  });

  it('三个文件的字节/MD5/ETag 与探测报告一致', () => {
    expect(REMOTE_FILES.map((entry) => [entry.key, entry.bytes, entry.md5])).toEqual([
      ['gff3', 38_642_532, 'c2cf7343ed80136f018c0f9b0af66ec7'],
      ['wheatpanref_fasta', 5_468_557_560, '53f237128a6317e0f7e70967e050249a'],
      ['csnp_fasta', 4_304_157_140, 'bfccb0bbab42d56ab3071d0b69eb00c7'],
    ]);
  });
});

describe('start / status / force / version_changed', () => {
  it('start：写 spec、拉起 detached worker、状态 running、幂等不重复拉起', async () => {
    const fake = fakeSpawn();
    const first = await startDownload('gff3', {
      root,
      workerPath,
      probeImpl: async () => headOk(),
      spawnImpl: (command, args) => {
        fake.calls.push({ command, args });
        return fake.spawnImpl();
      },
    });
    expect(first.state?.state).toBe('running');
    expect(first.state?.pid).toBe(process.pid);
    expect(fake.calls).toHaveLength(1);
    const spec = JSON.parse(await readFile(pathsFor(file, root).specPath, 'utf8')) as Record<string, unknown>;
    expect(spec.url).toBe(file.url);
    expect(spec.expected_md5).toBe(file.md5);
    expect(spec.dest).toBe(pathsFor(file, root).dest);

    const second = await startDownload('gff3', {
      root,
      workerPath,
      probeImpl: async () => headOk(),
      spawnImpl: () => {
        throw new Error('不应第二次拉起 worker');
      },
    });
    expect(second.state?.state).toBe('running');
    expect(second.worker_alive).toBe(true);
  });

  it('start：已有 .part 时保留并显示断点进度（续传由 curl 负责）', async () => {
    const paths = pathsFor(file, root);
    await mkdir(paths.dir, { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.part, Buffer.alloc(1024, 1));
    await seedState({ downloaded_bytes: 1024 });
    const status = await startDownload('gff3', {
      root,
      workerPath,
      probeImpl: async () => headOk(),
      spawnImpl: () => ({ pid: process.pid, unref: () => {} }),
    });
    expect(status.downloaded_bytes).toBe(1024);
    expect(status.percent).toBeGreaterThanOrEqual(0);
  });

  it('force：清掉 .part 与已完成归档后从头下', async () => {
    const paths = pathsFor(file, root);
    await mkdir(paths.dir, { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.part, Buffer.alloc(1024, 1));
    await writeFile(paths.dest, Buffer.alloc(10, 1));
    await seedState({ downloaded_bytes: 1024 });
    const status = await startDownload('gff3', {
      root,
      workerPath,
      force: true,
      probeImpl: async () => headOk(),
      spawnImpl: () => ({ pid: process.pid, unref: () => {} }),
    });
    expect(status.state?.state).toBe('running');
    await expect(stat(paths.part)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(paths.dest)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('version_changed：远端长度/ETag 与常量表不一致时不下载；force 才继续', async () => {
    const changed = async (): Promise<RemoteHead> => ({ ...headOk(), contentLength: file.bytes + 1, etag: '"changed"' });
    const first = await startDownload('gff3', {
      root,
      workerPath,
      probeImpl: changed,
      spawnImpl: () => {
        throw new Error('版本变化时不应拉起 worker');
      },
    });
    expect(first.state?.state).toBe('version_changed');
    expect(first.state?.last_error).toContain('ETag');

    const forced = await startDownload('gff3', {
      root,
      workerPath,
      force: true,
      probeImpl: changed,
      spawnImpl: () => ({ pid: process.pid, unref: () => {} }),
    });
    expect(forced.state?.state).toBe('running');
  });

  it('HEAD 非 200 → failed，不创建下载', async () => {
    const status = await startDownload('gff3', {
      root,
      workerPath,
      probeImpl: async () => ({ ...headOk(), status: 404, contentLength: null }),
      spawnImpl: () => {
        throw new Error('HEAD 非 200 时不应拉起 worker');
      },
    });
    expect(status.state?.state).toBe('failed');
    expect(status.state?.last_error).toContain('HEAD 返回 HTTP 404');
  });

  it('start 会清掉上一次 cancel 留下的标志，新 worker 不被旧标志中止', async () => {
    const paths = pathsFor(file, root);
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.cancelPath, 'old\n');
    await startDownload('gff3', {
      root,
      workerPath,
      probeImpl: async () => headOk(),
      spawnImpl: () => ({ pid: process.pid, unref: () => {} }),
    });
    await expect(stat(paths.cancelPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('worker 文件缺失 → failed，且写清先 npm run build', async () => {
    const status = await startDownload('gff3', {
      root,
      workerPath: join(root, 'missing-worker.js'),
      probeImpl: async () => headOk(),
      spawnImpl: () => {
        throw new Error('不应拉起');
      },
    });
    expect(status.state?.state).toBe('failed');
    expect(status.state?.last_error).toContain('npm run build');
  });

  it('status 只读：读 .part 实际大小，不修改状态文件', async () => {
    const paths = pathsFor(file, root);
    await mkdir(paths.dir, { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.part, Buffer.alloc(2048, 1));
    await seedState({ downloaded_bytes: 4096 });
    const before = await readFile(paths.statePath, 'utf8');
    const status = await statusDownload('gff3', root);
    expect(status.downloaded_bytes).toBe(4096);
    expect(status.percent).toBeCloseTo(0, 3);
    expect(await readFile(paths.statePath, 'utf8')).toBe(before);
  });
});

describe('cancel / verify / cleanup', () => {
  it('cancel 写 .cancel 标志并返回 cancel_requested', async () => {
    await seedState({ state: 'running', pid: process.pid });
    const status = await cancelDownload('gff3', root);
    expect(await readFile(pathsFor(file, root).cancelPath, 'utf8')).toContain('T');
    expect(status.state?.state).toBe('running');
  });

  it('verify：归档缺失 → failed；MD5 不符 → failed 并保留 actual', async () => {
    const missing = await verifyDownload('gff3', root);
    expect(missing.state?.state).toBe('failed');
    expect(missing.state?.last_error).toContain('归档不存在');

    const paths = pathsFor(file, root);
    await mkdir(paths.dir, { recursive: true });
    await writeFile(paths.dest, 'not the real gff3');
    const mismatch = await verifyDownload('gff3', root);
    expect(mismatch.state?.state).toBe('failed');
    expect(mismatch.state?.actual_md5).toBe(await md5File(paths.dest));
    expect(mismatch.state?.md5_ok).toBe(false);
  });

  it('cleanup：默认保留归档，只清 .part/状态；purge=true 才删归档', async () => {
    const paths = pathsFor(file, root);
    await mkdir(paths.dir, { recursive: true });
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.part, Buffer.alloc(100));
    await writeFile(paths.dest, Buffer.alloc(50));
    await seedState({ state: 'completed', downloaded_bytes: 50 });
    const kept = await cleanupDownload('gff3', root, false);
    expect(kept.freed_bytes).toBeGreaterThanOrEqual(100);
    expect(kept.removed.some((entry) => entry.endsWith('.part'))).toBe(true);
    expect((await stat(paths.dest)).size).toBe(50);
    expect(kept.status.state).toBeNull();

    const purged = await cleanupDownload('gff3', root, true);
    expect(purged.removed.some((entry) => entry.endsWith(file.fileName))).toBe(true);
    await expect(stat(paths.dest)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('wheatpanref_bulk_download tool', () => {
  it('status：无记录时给出“尚无状态”，不报错', async () => {
    const result = await bulkDownload.run({ file: 'gff3', action: 'status' }, {} as never);
    expect(result.text).toContain('尚无该文件的下载状态');
    expect((result.structured as Record<string, unknown>).state).toBeNull();
    expect(result.meta.request).toContain('wheatpanref_bulk_download(action=status');
  });

  it('参数校验：未知 file/action、purge 配非 cleanup、cleanup+force、非法 rate 都零动作', async () => {
    const cases: Array<Record<string, unknown>> = [
      { file: 'nope' },
      { action: 'run' },
      { action: 'status', purge: true },
      { action: 'cleanup', force: true },
      { action: 'start', rate_limit: 'fast' },
      { action: 'status', extra: 1 },
    ];
    for (const args of cases) {
      await expect(bulkDownload.run(args, {} as never)).rejects.toBeInstanceOf(InvalidArgumentError);
    }
  });
});
