/**
 * 下载器编排层测试：断点续传、Range 不支持、sha256 不匹配、aria2c 缺失降级。
 *
 * 传输仍然是真 curl；本地起一个支持/不支持 Range 的 HTTP 服务，不联网。
 */

import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  downloadAll,
  fileNameFor,
  normalizeConcurrency,
  normalizeRate,
  renderDownloadLog,
} from '../src/download/index.js';

interface ServerOptions {
  body: Buffer;
  supportRange: boolean;
}

interface RecordedRequest {
  method: string;
  range: string | null;
}

interface TestServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

const servers: TestServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) {
    const { rmSync } = await import('node:fs');
    rmSync(dir, { recursive: true, force: true });
  }
});

function cacheDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'download-test-'));
  dirs.push(dir);
  return dir;
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

async function startServer(options: ServerOptions): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const range = typeof req.headers.range === 'string' ? req.headers.range : null;
    requests.push({ method: req.method ?? 'GET', range });
    const total = options.body.length;
    res.setHeader('Content-Length', String(total));
    if (options.supportRange) res.setHeader('Accept-Ranges', 'bytes');
    if (req.method === 'HEAD') {
      res.statusCode = 200;
      res.end();
      return;
    }
    const match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    if (options.supportRange && match) {
      const start = Number.parseInt(match[1] as string, 10);
      const end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
      const chunk = options.body.subarray(start, end + 1);
      res.statusCode = 206;
      res.setHeader('Content-Length', String(chunk.length));
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.end(chunk);
      return;
    }
    res.statusCode = 200;
    res.end(options.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server 没有拿到端口');
  const testServer: TestServer = {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  servers.push(testServer);
  return testServer;
}

describe('参数归一化', () => {
  it('限速与并发默认值/硬上限', () => {
    expect(normalizeRate(undefined)).toBe('20M');
    expect(normalizeRate('off')).toBeNull();
    expect(normalizeRate('500K')).toBe('500K');
    expect(() => normalizeRate('20MB')).toThrow();
    expect(normalizeConcurrency(undefined)).toEqual({ value: 4, clamped: false });
    expect(normalizeConcurrency(99)).toEqual({ value: 8, clamped: true });
    expect(() => normalizeConcurrency(0)).toThrow();
  });

  it('文件名来自 URL，显式名优先', () => {
    expect(fileNameFor('https://x.org/a/b%20c.vcf.gz?x=1')).toBe('b c.vcf.gz');
    expect(fileNameFor('https://x.org/', 'given.txt')).toBe('given.txt');
  });
});

describe('真 curl 编排', () => {
  it('新下载：字节/sha256/manifest/log 齐全', async () => {
    const body = Buffer.alloc(120_000);
    for (let i = 0; i < body.length; i += 1) body[i] = i % 251;
    const server = await startServer({ body, supportRange: true });
    const dir = cacheDir();
    const url = `${server.url}/data.bin`;

    const manifest = await downloadAll([{ url, sha256: sha256(body) }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
    });

    const task = manifest.tasks[0];
    expect(task.state).toBe('completed');
    expect(task.bytes_on_disk).toBe(body.length);
    expect(task.bytes_downloaded).toBe(body.length);
    expect(task.total_bytes).toBe(body.length);
    expect(task.sha256).toBe(sha256(body));
    expect(task.expected_sha256).toBe(sha256(body));
    expect(task.content_length_matches).toBe(true);
    expect(task.http_status).toBe(200);
    expect(task.resume_count).toBe(0);
    expect(task.tool).toBe('curl');
    expect(task.tool_version).toContain('curl');
    expect(task.elapsed_s).toBeGreaterThanOrEqual(0);
    expect(readFileSync(task.path as string).equals(body)).toBe(true);
    expect(existsSync(path.join(dir, 'manifest.json'))).toBe(true);
    const log = readFileSync(path.join(dir, 'download-log.md'), 'utf8');
    expect(log).toContain('# 下载记录');
    expect(log).toContain(url);
    expect(manifest.settings.rate_limit).toBeNull();
  }, 20_000);

  it('断点续传：已有 .part 时从断点继续并累计 resume_count', async () => {
    const body = Buffer.alloc(200_000);
    for (let i = 0; i < body.length; i += 1) body[i] = (i * 7) % 256;
    const server = await startServer({ body, supportRange: true });
    const dir = cacheDir();
    const url = `${server.url}/resume.bin`;
    const finalPath = path.join(dir, 'resume.bin');
    writeFileSync(`${finalPath}.part`, body.subarray(0, 60_000));

    const manifest = await downloadAll([{ url, sha256: sha256(body) }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
    });

    const task = manifest.tasks[0];
    expect(task.state).toBe('completed');
    expect(task.resume_count).toBe(1);
    expect(task.resume_from_bytes).toBe(60_000);
    expect(task.bytes_downloaded).toBe(140_000);
    expect(task.bytes_on_disk).toBe(body.length);
    expect(task.http_status).toBe(206);
    expect(task.range_unsupported).toBe(false);
    expect(readFileSync(finalPath).equals(body)).toBe(true);
    const ranged = server.requests.filter((request) => request.range?.startsWith('bytes=60000-'));
    expect(ranged.length).toBeGreaterThan(0);
  }, 20_000);

  it('Range 不支持：从头下、记 range_unsupported、不静默', async () => {
    const body = Buffer.alloc(160_000, 7);
    const server = await startServer({ body, supportRange: false });
    const dir = cacheDir();
    const url = `${server.url}/norange.bin`;
    const finalPath = path.join(dir, 'norange.bin');
    writeFileSync(`${finalPath}.part`, body.subarray(0, 40_000));

    const manifest = await downloadAll([{ url }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
    });

    const task = manifest.tasks[0];
    expect(task.state).toBe('completed');
    expect(task.range_unsupported).toBe(true);
    expect(task.resume_count).toBe(0);
    expect(task.resume_from_bytes).toBe(0);
    expect(task.bytes_on_disk).toBe(body.length);
    expect(readFileSync(finalPath).equals(body)).toBe(true);
  }, 20_000);

  it('sha256 不匹配：删除落盘文件并报错', async () => {
    const body = Buffer.alloc(80_000, 3);
    const server = await startServer({ body, supportRange: true });
    const dir = cacheDir();
    const url = `${server.url}/bad-sha.bin`;
    const wrong = '0'.repeat(64);

    const manifest = await downloadAll([{ url, sha256: wrong }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
    });

    const task = manifest.tasks[0];
    expect(task.state).toBe('failed');
    expect(task.path).toBeNull();
    expect(task.sha256).toBe(sha256(body));
    expect(task.error).toContain('sha256 不匹配');
    expect(existsSync(path.join(dir, 'bad-sha.bin'))).toBe(false);
    expect(existsSync(path.join(dir, 'bad-sha.bin.part'))).toBe(false);
    expect(manifest.summary.failed).toBe(1);
    expect(manifest.summary.completed).toBe(0);
  }, 20_000);

  it('已存在且校验通过：跳过不重下', async () => {
    const body = Buffer.alloc(50_000, 9);
    const server = await startServer({ body, supportRange: true });
    const dir = cacheDir();
    const url = `${server.url}/skip.bin`;
    const first = await downloadAll([{ url, sha256: sha256(body) }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
    });
    expect(first.tasks[0]?.state).toBe('completed');
    const second = await downloadAll([{ url, sha256: sha256(body) }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
    });
    expect(second.tasks[0]?.state).toBe('completed');
    expect(second.tasks[0]?.skipped).toBe(true);
    expect(second.summary.total).toBe(1);
  }, 20_000);

  it('多 URL 并发 + aria2c 缺失自动降级 curl', async () => {
    const bodyA = Buffer.alloc(30_000, 1);
    const bodyB = Buffer.alloc(40_000, 2);
    const dir = cacheDir();
    const serverA = await startServer({ body: bodyA, supportRange: true });
    const serverB = await startServer({ body: bodyB, supportRange: true });

    const manifest = await downloadAll(
      [
        { url: `${serverA.url}/a.bin`, sha256: sha256(bodyA) },
        { url: `${serverB.url}/b.bin`, sha256: sha256(bodyB) },
      ],
      {
        destDir: dir,
        rateLimit: 'off',
        concurrency: 2,
        tool: 'aria2c',
        binaries: { aria2c: '/nonexistent/aria2c-for-test' },
      },
    );

    expect(manifest.summary.completed).toBe(2);
    expect(manifest.settings.fallback).toBe('aria2c_missing');
    expect(manifest.settings.effective_tool).toBe('curl');
    expect(manifest.settings.notes.join('\n')).toContain('降级 curl');
    expect(readFileSync(path.join(dir, 'a.bin')).equals(bodyA)).toBe(true);
    expect(readFileSync(path.join(dir, 'b.bin')).equals(bodyB)).toBe(true);
  }, 20_000);

  it('同批重名文件：后一个加 URL 指纹，不互相覆盖', async () => {
    const bodyA = Buffer.alloc(20_000, 4);
    const bodyB = Buffer.alloc(22_000, 5);
    const serverA = await startServer({ body: bodyA, supportRange: true });
    const serverB = await startServer({ body: bodyB, supportRange: true });
    const dir = cacheDir();
    const urlA = `${serverA.url}/same.bin`;
    const urlB = `${serverB.url}/same.bin`;

    const manifest = await downloadAll(
      [
        { url: urlA, sha256: sha256(bodyA) },
        { url: urlB, sha256: sha256(bodyB) },
      ],
      { destDir: dir, rateLimit: 'off', concurrency: 2 },
    );

    expect(manifest.summary.completed).toBe(2);
    expect(manifest.settings.notes.join('\n')).toContain('重名');
    const suffix = createHash('sha1').update(urlB).digest('hex').slice(0, 8);
    expect(readFileSync(path.join(dir, 'same.bin')).equals(bodyA)).toBe(true);
    expect(readFileSync(path.join(dir, `same-${suffix}.bin`)).equals(bodyB)).toBe(true);
  }, 20_000);
});

describe('交账渲染', () => {
  it('失败任务进入失败明细', () => {
    const log = renderDownloadLog({
      version: 1,
      generated_at: '2026-11-18T00:00:00.000Z',
      dest_dir: '/tmp/x',
      settings: {
        requested_tool: 'curl',
        effective_tool: 'curl',
        tool_version: 'curl 7.81.0',
        fallback: null,
        rate_limit: '20M',
        concurrency: 4,
        nice: 19,
        ionice: 'idle',
        aria2c_available: false,
        curl_available: true,
        notes: [],
      },
      summary: { total: 1, completed: 0, failed: 1, bytes: 0, elapsed_s: 1 },
      tasks: [
        {
          url: 'https://x/y',
          state: 'failed',
          path: null,
          bytes_downloaded: 0,
          bytes_on_disk: null,
          total_bytes: 10,
          elapsed_s: 1,
          resume_count: 0,
          resume_from_bytes: 0,
          range_unsupported: false,
          http_status: 403,
          sha256: null,
          expected_sha256: null,
          content_length_matches: null,
          tool: 'curl',
          tool_version: 'curl 7.81.0',
          skipped: false,
          error: 'curl exit 22: 403',
          started_at: '2026-11-18T00:00:00.000Z',
          finished_at: '2026-11-18T00:00:01.000Z',
        },
      ],
    });
    expect(log).toContain('## 失败明细');
    expect(log).toContain('403');
  });
});
