#!/usr/bin/env node
/**
 * WheatPanRef B 组下载 worker（detached 子进程）。
 *
 * 由 `download-state.ts` 以 `process.execPath [worker.js, spec.json]` 拉起，`stdio: 'ignore'`。
 * 传输交给 `src/download/`（curl `-C -`），本文件只负责：
 *   - 每 2 秒把 `.part` 实际大小写进状态文件（进度可查）；
 *   - 轮询 `.cancel` 并中止 curl（下个块边界/当前进程收到 SIGTERM，`.part` 保留）；
 *   - 完成后核对 MD5，写 `completed`/`failed`；
 *   - 进程重启不影响状态：状态在文件里，`start` 可续传。
 *
 * **不手写分块/续传**：Range/206/续传由 curl 负责；本文件不拼 Range 头。
 */

import { readFile, rename, rm, stat, writeFile, chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { downloadAll } from '../../download/index.js';
import { md5File } from './download-state.js';

interface Spec {
  schema_version: 1;
  file: string;
  url: string;
  dest: string;
  part: string;
  state_path: string;
  cancel_path: string;
  total_bytes: number;
  expected_md5: string;
  rate_limit: string;
  etag: string | null;
}

interface WorkerState {
  schema_version: 1;
  file: string;
  url: string;
  dest: string;
  part: string;
  state_path: string;
  state: string;
  total_bytes: number;
  downloaded_bytes: number;
  expected_md5: string;
  actual_md5: string | null;
  md5_ok: boolean | null;
  sha256: string | null;
  etag: string | null;
  last_modified: string | null;
  range_supported: boolean | null;
  rate_limit: string;
  started_at: string;
  updated_at: string;
  completed_at: string | null;
  pid: number | null;
  attempts: number;
  last_error: string | null;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  const specPath = process.argv[2];
  if (!specPath) throw new Error('缺少 spec 路径');
  const spec = JSON.parse(await readFile(specPath, 'utf8')) as Spec;
  if (spec.schema_version !== 1) throw new Error(`未知的 spec schema_version=${String(spec.schema_version)}`);

  await mkdir(path.dirname(spec.state_path), { recursive: true, mode: 0o700 });
  const base: WorkerState = {
    schema_version: 1,
    file: spec.file,
    url: spec.url,
    dest: spec.dest,
    part: spec.part,
    state_path: spec.state_path,
    state: 'running',
    total_bytes: spec.total_bytes,
    downloaded_bytes: 0,
    expected_md5: spec.expected_md5,
    actual_md5: null,
    md5_ok: null,
    sha256: null,
    etag: spec.etag,
    last_modified: null,
    range_supported: null,
    rate_limit: spec.rate_limit,
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    completed_at: null,
    pid: process.pid,
    attempts: 1,
    last_error: null,
  };
  // 复用父进程已写好的状态（保留 started_at/attempts/etag 等），只把 pid/state 改成本进程。
  try {
    const previous = JSON.parse(await readFile(spec.state_path, 'utf8')) as Partial<WorkerState>;
    Object.assign(base, previous, { pid: process.pid, state: 'running', updated_at: new Date().toISOString() });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  let writeChain: Promise<void> = Promise.resolve();
  const save = (patch: Partial<WorkerState>): Promise<void> => {
    Object.assign(base, patch, { updated_at: new Date().toISOString() });
    writeChain = writeChain.then(async () => {
      const tmp = `${spec.state_path}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmp, `${JSON.stringify(base, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, spec.state_path);
      await chmod(spec.state_path, 0o600).catch(() => {});
    });
    return writeChain;
  };

  await save({ state: 'running', pid: process.pid });

  const controller = new AbortController();
  let cancelled = false;
  let lastError: string | null = null;

  const tick = async (): Promise<void> => {
    if (await exists(spec.cancel_path)) {
      cancelled = true;
      controller.abort();
    }
    const bytes = (await sizeOf(spec.part)) ?? (await sizeOf(spec.dest)) ?? base.downloaded_bytes;
    await save({ downloaded_bytes: bytes });
  };

  const timer = setInterval(() => {
    void tick().catch(() => {});
  }, 2_000);
  timer.unref?.();

  let manifest;
  try {
    manifest = await downloadAll([{ url: spec.url }], {
      destDir: path.dirname(spec.dest),
      concurrency: 1,
      tool: 'curl',
      rateLimit: spec.rate_limit,
      signal: controller.signal,
      onEvent: (event) => {
        if (event.kind === 'task-failed') lastError = event.message;
      },
    });
  } catch (error) {
    const bytes = (await sizeOf(spec.dest)) ?? (await sizeOf(spec.part)) ?? 0;
    await save({
      state: cancelled ? 'paused' : 'failed',
      downloaded_bytes: bytes,
      last_error: cancelled
        ? '已取消（保留 .part，下次 start 可续）'
        : `下载器失败：${error instanceof Error ? error.message : String(error)}`,
    });
    await rm(spec.cancel_path, { force: true });
    return cancelled ? 0 : 1;
  } finally {
    clearInterval(timer);
  }

  const task = manifest.tasks.find((entry) => entry.url === spec.url);
  const bytes = (await sizeOf(spec.dest)) ?? (await sizeOf(spec.part)) ?? 0;
  if (task?.state === 'completed') {
    const actual = await md5File(spec.dest);
    const ok = actual === spec.expected_md5;
    await save({
      state: ok ? 'completed' : 'failed',
      downloaded_bytes: bytes,
      actual_md5: actual,
      md5_ok: ok,
      sha256: task.sha256,
      completed_at: ok ? new Date().toISOString() : null,
      last_error: ok ? null : `MD5 不匹配：期望 ${spec.expected_md5}，实际 ${actual}；文件保留，需 force=true 重下或 cleanup`,
    });
    await rm(spec.cancel_path, { force: true });
    return ok ? 0 : 1;
  }

  const cancelledNow = cancelled || (await exists(spec.cancel_path));
  const error = task?.error ?? lastError ?? '下载失败（未拿到任务结果）';
  await save({
    state: cancelledNow ? 'paused' : 'failed',
    downloaded_bytes: bytes,
    sha256: task?.sha256 ?? null,
    last_error: cancelledNow ? '已取消（保留 .part，下次 start 可续）' : error,
  });
  await rm(spec.cancel_path, { force: true });
  return cancelledNow ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`wheatpanref download worker 失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
