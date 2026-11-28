/**
 * aria2c 稀疏 `.part` 回归测试（此前的回归）。
 *
 * 背景：aria2c 8 连接会 ftruncate/预扩展 `.part`，`stat().size` 不等于真实已下字节；
 * 旧逻辑在 `size == Content-Length` 时直接把稀疏文件 hash → rename 成终态并报 completed。
 *
 * 这里用本地 HTTP 服务（不联网）覆盖：
 * - 负向：全稀疏 `.part`（表观 = Content-Length、真实 0 B）必须被拒绝，不 rename、不 completed；
 * - 负向（CLI）：同一场景跑真实 CLI，断言进程 exit_code != 0；
 * - 正向：aria2c 通道正常下载仍能 completed、字节与 sha256 对齐（真实 aria2c 可用时另跑一遍）。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { downloadAll } from '../src/download/index.js';

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];
const dirs: string[] = [];
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const aria2cAvailable = (() => {
  const res = spawnSync('aria2c', ['--version'], { encoding: 'utf8' });
  return !res.error && res.status === 0;
})();

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeBody(size: number): Buffer {
  const body = Buffer.alloc(size);
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 37 + 11) % 256;
  return body;
}

async function startServer(body: Buffer): Promise<TestServer> {
  const server: Server = createServer((req, res) => {
    const total = body.length;
    res.setHeader('Content-Length', String(total));
    res.setHeader('Accept-Ranges', 'bytes');
    if (req.method === 'HEAD') {
      res.statusCode = 200;
      res.end();
      return;
    }
    const range = typeof req.headers.range === 'string' ? req.headers.range : null;
    const match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    if (match) {
      const start = Number.parseInt(match[1] as string, 10);
      const end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
      const chunk = body.subarray(start, end + 1);
      res.statusCode = 206;
      res.setHeader('Content-Length', String(chunk.length));
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.end(chunk);
      return;
    }
    res.statusCode = 200;
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server 没有拿到端口');
  const testServer: TestServer = {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  servers.push(testServer);
  return testServer;
}

/** 只应答 `--version` 的 aria2c 桩；真被调去传输就留标记，测试据此断言“没触发传输”。 */
function aria2cVersionOnlyStub(): { bin: string; marker: string } {
  const dir = tempDir('aria2c-stub-');
  const bin = path.join(dir, 'aria2c');
  const marker = path.join(dir, 'transfer-invoked.log');
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "aria2 版本 1.36.0-test-stub"
  exit 0
fi
echo "$@" >> ${JSON.stringify(marker)}
exit 0
`,
  );
  chmodSync(bin, 0o755);
  return { bin, marker };
}

/** 用 curl 冒充 aria2c 的正常传输（无 aria2c 的 CI 也能跑通正向编排路径）。 */
function aria2cDownloadingStub(): string {
  const dir = tempDir('aria2c-stub-');
  const bin = path.join(dir, 'aria2c');
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "aria2 版本 1.36.0-test-stub"
  exit 0
fi
dir=""
out=""
url=""
for arg in "$@"; do
  case "$arg" in
    --dir=*) dir="\${arg#--dir=}" ;;
    --out=*) out="\${arg#--out=}" ;;
    http://*|https://*) url="$arg" ;;
  esac
done
exec curl -sS -L -C - -o "$dir/$out" "$url"
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function sparsePart(file: string, size: number): void {
  writeFileSync(file, '');
  truncateSync(file, size);
}

describe('aria2c 稀疏 .part（此前的回归）', () => {
  it('负向：表观尺寸 == Content-Length 的稀疏 .part 必须拒绝，不 completed、不 rename', async () => {
    const body = makeBody(120_000);
    const server = await startServer(body);
    const dir = tempDir('download-sparse-');
    const url = `${server.url}/sparse.bin`;
    const finalPath = path.join(dir, 'sparse.bin');
    const partPath = `${finalPath}.part`;
    sparsePart(partPath, body.length);
    expect(statSync(partPath).size).toBe(body.length);
    const stub = aria2cVersionOnlyStub();

    const manifest = await downloadAll([{ url }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
      tool: 'aria2c',
      binaries: { aria2c: stub.bin },
    });

    const task = manifest.tasks[0];
    expect(task?.state).toBe('failed');
    expect(task?.path).toBeNull();
    expect(task?.bytes_downloaded).toBe(0);
    expect(task?.bytes_on_disk).toBeNull();
    expect(task?.content_length_matches).toBeNull();
    expect(task?.sha256).toBeNull();
    expect(task?.error).toContain('拒绝');
    expect(task?.error).toContain('.aria2 控制文件');
    expect(existsSync(finalPath)).toBe(false);
    expect(existsSync(partPath)).toBe(false);
    expect(existsSync(stub.marker)).toBe(false);
    expect(manifest.summary.completed).toBe(0);
    expect(manifest.summary.failed).toBe(1);
  }, 20_000);

  it('负向（CLI）：同一稀疏 .part 场景 exit_code != 0，manifest 记 failed', async () => {
    const body = makeBody(120_000);
    const server = await startServer(body);
    const dir = tempDir('download-sparse-cli-');
    const url = `${server.url}/sparse-cli.bin`;
    const finalPath = path.join(dir, 'sparse-cli.bin');
    sparsePart(`${finalPath}.part`, body.length);

    // CLI 只认 PATH 里的 aria2c；放一个应答 --version 的桩在最前面。
    const stub = aria2cVersionOnlyStub();
    const stubDir = path.dirname(stub.bin);
    const viteNode = path.join(repoRoot, 'node_modules', 'vite-node', 'vite-node.mjs');
    const cli = path.join(repoRoot, 'src', 'download', 'cli.ts');
    // 必须异步 spawn：CLI 要访问本进程里的测试 HTTP 服务，spawnSync 会阻塞事件循环把服务卡死。
    const res = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [viteNode, cli, url, '--dest', dir, '--rate', 'off', '--tool', 'aria2c', '--json'],
        {
          cwd: repoRoot,
          env: { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
        },
      );
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });

    expect(res.code, res.stderr).toBe(1);
    expect(existsSync(finalPath)).toBe(false);
    const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as {
      summary: { completed: number; failed: number };
      tasks: Array<{ state: string; bytes_downloaded: number; path: string | null; error: string | null }>;
    };
    expect(manifest.summary.completed).toBe(0);
    expect(manifest.summary.failed).toBe(1);
    expect(manifest.tasks[0]?.state).toBe('failed');
    expect(manifest.tasks[0]?.path).toBeNull();
    expect(manifest.tasks[0]?.bytes_downloaded).toBe(0);
    expect(manifest.tasks[0]?.error).toContain('.aria2 控制文件');
    expect(existsSync(stub.marker)).toBe(false);
  }, 30_000);

  it('正向：aria2c 通道正常下载 completed，字节与 sha256 对齐（桩传输）', async () => {
    const body = makeBody(300_000);
    const server = await startServer(body);
    const dir = tempDir('download-aria2c-stub-');
    const url = `${server.url}/ok-stub.bin`;
    const sha256 = createHash('sha256').update(body).digest('hex');

    const manifest = await downloadAll([{ url, sha256 }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
      tool: 'aria2c',
      binaries: { aria2c: aria2cDownloadingStub() },
    });

    const task = manifest.tasks[0];
    expect(task?.state).toBe('completed');
    expect(task?.path).toBe(path.join(dir, 'ok-stub.bin'));
    expect(task?.bytes_downloaded).toBe(body.length);
    expect(task?.bytes_on_disk).toBe(body.length);
    expect(task?.total_bytes).toBe(body.length);
    expect(task?.content_length_matches).toBe(true);
    expect(task?.sha256).toBe(sha256);
    expect(task?.resume_from_bytes).toBe(0);
    expect(readFileSync(task?.path as string).equals(body)).toBe(true);
    expect(existsSync(path.join(dir, 'ok-stub.bin.part'))).toBe(false);
    expect(existsSync(path.join(dir, 'ok-stub.bin.part.aria2'))).toBe(false);
  }, 30_000);

  it('缺 .aria2 的部分 .part：不采信表观尺寸，删除并从 0 重下', async () => {
    const body = makeBody(300_000);
    const server = await startServer(body);
    const dir = tempDir('download-aria2c-restart-');
    const url = `${server.url}/restart.bin`;
    const finalPath = path.join(dir, 'restart.bin');
    const partPath = `${finalPath}.part`;
    writeFileSync(partPath, body.subarray(0, 40_000));
    const sha256 = createHash('sha256').update(body).digest('hex');

    const manifest = await downloadAll([{ url, sha256 }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
      tool: 'aria2c',
      binaries: { aria2c: aria2cDownloadingStub() },
    });

    const task = manifest.tasks[0];
    expect(task?.state).toBe('completed');
    expect(task?.bytes_downloaded).toBe(body.length);
    expect(task?.resume_count).toBe(0);
    expect(task?.resume_from_bytes).toBe(0);
    expect(task?.sha256).toBe(sha256);
    expect(readFileSync(finalPath).equals(body)).toBe(true);
  }, 30_000);

  it.skipIf(!aria2cAvailable)('正向（真实 aria2c）：正常下载 completed，字节与 sha256 对齐', async () => {
    const body = makeBody(4_000_000);
    const server = await startServer(body);
    const dir = tempDir('download-aria2c-real-');
    const url = `${server.url}/ok-real.bin`;
    const sha256 = createHash('sha256').update(body).digest('hex');

    const manifest = await downloadAll([{ url, sha256 }], {
      destDir: dir,
      rateLimit: 'off',
      concurrency: 1,
      tool: 'aria2c',
    });

    const task = manifest.tasks[0];
    expect(task?.state).toBe('completed');
    expect(task?.tool).toBe('aria2c');
    expect(task?.bytes_downloaded).toBe(body.length);
    expect(task?.bytes_on_disk).toBe(body.length);
    expect(task?.total_bytes).toBe(body.length);
    expect(task?.content_length_matches).toBe(true);
    expect(task?.sha256).toBe(sha256);
    expect(task?.expected_sha256).toBe(sha256);
    expect(readFileSync(task?.path as string).equals(body)).toBe(true);
  }, 45_000);
});
