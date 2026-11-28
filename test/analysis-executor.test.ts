import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  classifyRemoteFailure,
  makeRunId,
  md5File,
  normalizeConfig,
  planResume,
  quotaCheck,
  sanitizeConfigForRecord,
  sanitizeUser,
  sha256File,
  stepLockPath,
  writeLease,
  type StepRecord,
} from '../analysis/executor/lib.js';
import { RemoteExecutor, scriptedTransport } from '../analysis/executor/remote.js';

const REPO = path.resolve(new URL('../', import.meta.url).pathname);
const RUN_CLI = path.join(REPO, 'analysis', 'executor', 'run.mjs');
const LOCAL_CONFIG = path.join(REPO, 'analysis', 'executor', 'examples', 'executor-local.json');
const CREATED: string[] = [];

afterEach(() => {
  for (const dir of CREATED.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  CREATED.push(dir);
  return dir;
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [RUN_CLI, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function parseJson(text: string): Record<string, unknown> {
  return JSON.parse(text.slice(text.indexOf('{'))) as Record<string, unknown>;
}

const RESUME_STEPS = [
  '# test',
  '01\taux\tone\tbash -c \'printf "step01\\n" >> "$DATA/attempts.log"; printf "a\\n" > "$DATA/a.txt"\'\t$DATA/a.txt',
  '02\taux\ttwo\tbash -c \'printf "step02\\n" >> "$DATA/attempts.log"; if [ ! -f "$DATA/unlock" ]; then exit 3; fi; printf "b\\n" > "$DATA/b.txt"\'\t$DATA/b.txt',
  '03\taux\tthree\tbash -c \'printf "step03\\n" >> "$DATA/attempts.log"; printf "c\\n" > "$DATA/c.txt"\'\t$DATA/c.txt',
  '',
].join('\n');

describe('executor identity / config', () => {
  it('builds run_id with sanitised caller identity and timestamp', () => {
    const runId = makeRunId({ user: 'Alice B', now: new Date('2026-11-23T15:45:00'), nonce: 'ab12' });
    expect(runId).toBe('run-alice-b-20261123-154500-ab12');
    expect(sanitizeUser('  ../Weird USER  ')).toBe('weird-user');
    expect(sanitizeUser('')).toBe('anon');
  });

  it('rejects credentials in executor config instead of copying them', () => {
    expect(() => normalizeConfig({ kind: 'remote', password: 'x' })).toThrow(/凭证/);
    expect(() => normalizeConfig({ kind: 'remote', remote: { host: 'h', workdir: '/w', passphrase: 'x' } })).toThrow(/凭证/);
    expect(() => normalizeConfig({ kind: 'remote', remote: { host: 'h' } })).toThrow(/workdir/);
  });

  it('expands ${ENV} placeholders and refuses to leave them empty', () => {
    const config = normalizeConfig(
      { kind: 'local', runner: { argv: ['${MY_RUNNER}', '-lc'] } },
      { MY_RUNNER: '/usr/bin/bash' },
    );
    expect(config.runner?.argv[0]).toBe('/usr/bin/bash');
    expect(() => normalizeConfig({ kind: 'local', runner: { argv: ['${MISSING_VAR}'] } }, {})).toThrow(/MISSING_VAR/);
  });

  it('records only a sanitised remote config (no private key path)', () => {
    const config = normalizeConfig({
      kind: 'remote',
      remote: { host: 'target', workdir: '/work', repo: '/work/repo', data_dir: '/work/data', identity_file: '/home/me/.ssh/id_ed25519' },
    });
    const record = sanitizeConfigForRecord(config) as { remote: Record<string, unknown> };
    expect(record.remote).toMatchObject({ host: 'target', workdir: '/work', identity_file: 'id_ed25519' });
    expect(JSON.stringify(record)).not.toContain('/home/me');
  });
});

describe('executor failure classification', () => {
  it('classifies the four required remote failure classes', () => {
    expect(classifyRemoteFailure({ stderr: 'ssh: connect to host h port 22: Connection refused', code: 255 })).toBe('EXECUTOR_UNREACHABLE');
    expect(classifyRemoteFailure({ stderr: 'Permission denied (publickey).', code: 255 })).toBe('EXECUTOR_AUTH_FAILED');
    expect(classifyRemoteFailure({ timedOut: true })).toBe('EXECUTOR_TIMEOUT');
    expect(classifyRemoteFailure({ stdout: 'ENV_MISSING' })).toBe('ENV_MISSING');
  });
});

describe('resume planning', () => {
  function record(step: string, exit: number, outputs: StepRecord['outputs']): StepRecord {
    return {
      step,
      name: 'aux',
      argv: ['bash'],
      command: 'true',
      exit_code: exit,
      started_at: '2026-11-23T00:00:00.000Z',
      ended_at: '2026-11-23T00:00:01.000Z',
      seconds: 1,
      reused: false,
      outputs,
      log: null,
      executor: { kind: 'local' },
    };
  }

  it('reuses completed steps whose output md5 still matches and resumes at the first failure', () => {
    const dir = tempDir('m5-resume-');
    writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    const steps = [
      { id: '01', panel: 'aux', title: 'a', command: 'true', outputs: ['a.txt'] },
      { id: '02', panel: 'aux', title: 'b', command: 'false', outputs: ['b.txt'] },
      { id: '03', panel: 'aux', title: 'c', command: 'true', outputs: ['c.txt'] },
    ];
    const run = {
      steps: [
        record('01', 0, [{ path: 'a.txt', md5: md5File(path.join(dir, 'a.txt')), bytes: 2 }]),
        record('02', 3, []),
      ],
    };
    const plan = planResume(dir, run, steps);
    expect(plan.from_index).toBe(1);
    expect(plan.reused_steps.map((item) => item.step)).toEqual(['01']);
  });

  it('does not reuse a step whose product changed on disk', () => {
    const dir = tempDir('m5-resume-');
    writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const steps = [{ id: '01', panel: 'aux', title: 'a', command: 'true', outputs: ['a.txt'] }];
    const run = { steps: [record('01', 0, [{ path: 'a.txt', md5: md5File(path.join(dir, 'a.txt')), bytes: 2 }])] };
    writeFileSync(path.join(dir, 'a.txt'), 'other\n');
    const plan = planResume(dir, run, steps);
    expect(plan.from_index).toBe(0);
    expect(plan.reason).toMatch(/md5/);
  });
});

describe('quota leases', () => {
  it('counts only live runs and blocks the next one', () => {
    const runsRoot = tempDir('m5-quota-');
    const makeActive = (runId: string) => {
      const runDir = path.join(runsRoot, runId);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ run_id: runId, result: 'running' }));
      writeLease(runsRoot, {
        run_id: runId,
        user: 'tester',
        pid: process.pid,
        started_at: new Date().toISOString(),
        run_dir: runDir,
      });
    };
    makeActive('run-a-20261123-000000-aaaa');
    expect(quotaCheck(runsRoot, 2).ok).toBe(true);
    makeActive('run-b-20261123-000000-bbbb');
    const blocked = quotaCheck(runsRoot, 2);
    expect(blocked.ok).toBe(false);
    expect(blocked.active).toHaveLength(2);
    // 一个死 pid 的 lease 不算配额。
    writeFileSync(
      path.join(runsRoot, '.leases', 'run-dead-20261123-000000-cccc.json'),
      JSON.stringify({ run_id: 'run-dead-20261123-000000-cccc', pid: 999_999, run_dir: '/nope' }),
    );
    expect(quotaCheck(runsRoot, 2).active).toHaveLength(2);
  });

  it('puts the per-step lock under data_dir', () => {
    expect(stepLockPath('/data/run', '06')).toBe('/data/run/.locks/step-06.lock');
  });
});

describe('local executor CLI (real subprocess)', () => {
  it('records argv/exit/timings/md5/executor, then resumes without recomputing step 1', () => {
    const root = tempDir('m5-cli-');
    const dataDir = path.join(root, 'data');
    const runs = path.join(root, 'runs');
    mkdirSync(dataDir, { recursive: true });
    const stepsFile = path.join(root, 'steps.tsv');
    writeFileSync(stepsFile, RESUME_STEPS);

    const first = runCli([
      'run', '--family', 'wheat-mads', '--steps', stepsFile,
      '--data-dir', dataDir, '--run-root', runs,
      '--executor', LOCAL_CONFIG, '--json',
    ]);
    expect(first.status).toBe(1);
    const failed = parseJson(first.stdout);
    expect(failed.result).toBe('failed');
    expect(failed.failed_step).toBe('02');
    const runDir = String(failed.run_dir);
    const runJson = JSON.parse(readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    const step1 = runJson.steps.find((step: StepRecord) => step.step === '01');
    expect(step1.exit_code).toBe(0);
    expect(step1.argv.length).toBeGreaterThan(0);
    expect(step1.outputs[0]).toMatchObject({ path: path.join(dataDir, 'a.txt'), bytes: 2 });
    expect(step1.outputs[0].md5).toMatch(/^[0-9a-f]{32}$/);
    expect(step1.executor).toMatchObject({ kind: 'local' });
    expect(step1.started_at).toBeTruthy();
    expect(step1.ended_at).toBeTruthy();
    expect(runJson.env_snapshot.python3).toMatch(/Python/);

    const logBefore = sha256File(path.join(runDir, 'logs', 'step-01.log'));
    writeFileSync(path.join(dataDir, 'unlock'), '');
    const second = runCli(['resume', runDir, '--executor', LOCAL_CONFIG, '--json']);
    expect(second.status).toBe(0);
    const resumed = parseJson(second.stdout);
    expect(resumed.result).toBe('completed');
    expect(resumed.resumed_from_step).toBe('02');
    expect(resumed.reused_steps).toEqual(['01']);
    // 第 1 步没有重算：日志 sha256 不变，attempts.log 里只有一次 step01。
    expect(sha256File(path.join(runDir, 'logs', 'step-01.log'))).toBe(logBefore);
    const attempts = readFileSync(path.join(dataDir, 'attempts.log'), 'utf8').trim().split('\n');
    expect(attempts.filter((line) => line === 'step01')).toHaveLength(1);
    expect(attempts.filter((line) => line === 'step02')).toHaveLength(2);
    // 失败 attempt 的日志被保留，便于对比。
    expect(existsSync(path.join(runDir, 'logs', 'step-02.attempt-1.log'))).toBe(true);
    // 产物副本按 run 隔离。
    expect(readFileSync(path.join(runDir, 'artifacts', 'step-01', 'a.txt'), 'utf8')).toBe('a\n');
  }, 30_000);

  it('stops the run when its disk usage exceeds the per-run quota', () => {
    const root = tempDir('m5-disk-');
    const dataDir = path.join(root, 'data');
    const runs = path.join(root, 'runs');
    mkdirSync(dataDir, { recursive: true });
    const stepsFile = path.join(root, 'steps.tsv');
    writeFileSync(
      stepsFile,
      '01\taux\twrite\tbash -c \'printf "hello\\n" > "$DATA/x.txt"\'\t$DATA/x.txt\n',
    );
    const configFile = path.join(root, 'executor.json');
    writeFileSync(
      configFile,
      JSON.stringify({ kind: 'local', timeout_seconds: 30, quota: { max_concurrent_runs: 2, max_run_bytes: 1, failed_retention_days: 7 } }),
    );
    const result = runCli([
      'run', '--family', 'wheat-mads', '--steps', stepsFile,
      '--data-dir', dataDir, '--run-root', runs, '--executor', configFile, '--json',
    ]);
    expect(result.status).toBe(3);
    const payload = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    expect(payload.error.code).toBe('QUOTA_DISK_EXCEEDED');
  }, 30_000);

  it('reaps only old failed runs, dry-run first', () => {
    const root = tempDir('m5-reap-');
    const dataDir = path.join(root, 'data');
    const runs = path.join(root, 'runs');
    mkdirSync(dataDir, { recursive: true });
    const makeRun = (runId: string, result: string, endedAt: string) => {
      const dir = path.join(runs, runId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ run_id: runId, result, ended_at: endedAt }));
    };
    const old = '2026-01-01T00:00:00.000Z';
    makeRun('run-a-20260101-000000-aaaa', 'failed', old);
    makeRun('run-b-20260101-000000-bbbb', 'completed', old);
    const dry = runCli(['reap', '--data-dir', dataDir, '--run-root', runs]);
    expect(dry.status).toBe(0);
    const plan = JSON.parse(dry.stdout);
    expect(plan.dry_run).toBe(true);
    expect(plan.removable.map((item: { run_id: string }) => item.run_id)).toEqual(['run-a-20260101-000000-aaaa']);
    expect(existsSync(path.join(runs, 'run-a-20260101-000000-aaaa'))).toBe(true);
    const applied = runCli(['reap', '--data-dir', dataDir, '--run-root', runs, '--apply']);
    expect(applied.status).toBe(0);
    expect(existsSync(path.join(runs, 'run-a-20260101-000000-aaaa'))).toBe(false);
    expect(existsSync(path.join(runs, 'run-b-20260101-000000-bbbb'))).toBe(true);
  });

  it('rejects the same data_dir + step when another run holds the lock', async () => {
    const root = tempDir('m5-lock-');
    const dataDir = path.join(root, 'data');
    const runs = path.join(root, 'runs');
    mkdirSync(dataDir, { recursive: true });
    const stepsFile = path.join(root, 'steps.tsv');
    writeFileSync(stepsFile, '01\taux\tslow\tbash -c \'sleep 2; printf "x\\n" > "$DATA/x.txt"\'\t$DATA/x.txt\n');
    mkdirSync(runs, { recursive: true });

    const launch = (user: string) =>
      new Promise<number>((resolve) => {
        const child = spawn(
          process.execPath,
          [RUN_CLI, 'run', '--family', 'wheat-mads', '--steps', stepsFile,
            '--data-dir', dataDir, '--run-root', runs,
            '--executor', LOCAL_CONFIG, '--user', user, '--json'],
          { cwd: REPO, encoding: 'utf8' },
        );
        child.on('close', (code) => resolve(code ?? -1));
      });

    const codes = (await Promise.all([launch('caller-a'), launch('caller-b')])).sort();
    expect(codes).toEqual([0, 4]);
  }, 30_000);
});

describe('remote executor contract (no real target)', () => {
  const baseRun = (root: string) => ({
    runId: 'run-test-20261123-000000-abcd',
    run_dir: path.join(root, 'run'),
    runDir: path.join(root, 'run'),
    data_dir: path.join(root, 'data'),
    dataDir: path.join(root, 'data'),
    repo: path.join(root, 'repo'),
    repoRoot: path.join(root, 'repo'),
    params_file: path.join(root, 'repo', 'params.json'),
    paramsFile: path.join(root, 'repo', 'params.json'),
    family: 'test',
    species: 'test',
  });

  function makeConfig() {
    return normalizeConfig({
      kind: 'remote',
      remote: { host: 'target.example', workdir: '/work', repo: '/work/repo', data_dir: '/work/data' },
    });
  }

  async function expectPrepareCode(
    transport: ReturnType<typeof scriptedTransport>,
    code: string,
  ): Promise<void> {
    const root = tempDir('m5-remote-');
    mkdirSync(path.join(root, 'repo'), { recursive: true });
    writeFileSync(path.join(root, 'repo', 'params.json'), '{}');
    const executor = new RemoteExecutor(makeConfig(), { transport });
    await expect(executor.prepare(baseRun(root))).rejects.toMatchObject({ code });
  }

  it('EXECUTOR_UNREACHABLE when ssh cannot connect', async () => {
    await expectPrepareCode(
      scriptedTransport(() => ({ code: 255, stdout: '', stderr: 'ssh: connect to host target.example port 22: Connection refused' })),
      'EXECUTOR_UNREACHABLE',
    );
  });

  it('EXECUTOR_AUTH_FAILED when ssh rejects the key', async () => {
    await expectPrepareCode(
      scriptedTransport(() => ({ code: 255, stdout: '', stderr: 'Permission denied (publickey).' })),
      'EXECUTOR_AUTH_FAILED',
    );
  });

  it('EXECUTOR_TIMEOUT when the probe times out', async () => {
    await expectPrepareCode(
      scriptedTransport(() => ({ code: 137, stdout: '', stderr: '', timedOut: true })),
      'EXECUTOR_TIMEOUT',
    );
  });

  it('ENV_MISSING when the target has no python3', async () => {
    const transport = scriptedTransport((_req, index) => {
      if (index === 0) return { code: 0, stdout: 'ok', stderr: '' };
      if (index === 1) return { code: 0, stdout: 'OK', stderr: '' };
      return { code: 0, stdout: 'ENV_MISSING', stderr: '' };
    });
    await expectPrepareCode(transport, 'ENV_MISSING');
  });

  it('submits, polls and cancels through the injected transport', async () => {
    const root = tempDir('m5-remote-');
    mkdirSync(path.join(root, 'repo'), { recursive: true });
    writeFileSync(path.join(root, 'repo', 'params.json'), '{}');
    const transport = scriptedTransport((_req, index) => {
      if (index === 0) return { code: 0, stdout: 'ok', stderr: '' };
      if (index === 1) return { code: 0, stdout: 'OK', stderr: '' };
      if (index === 2) return { code: 0, stdout: '', stderr: '' };
      if (index === 3) return { code: 0, stdout: '', stderr: '' };
      if (index === 4) return { code: 0, stdout: '4242\n', stderr: '' };
      if (index === 5) return { code: 0, stdout: 'RUNNING', stderr: '' };
      if (index === 6) return { code: 0, stdout: '', stderr: '' };
      if (index === 7) return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '0', stderr: '' };
    });
    const executor = new RemoteExecutor(makeConfig(), { transport });
    await executor.prepare(baseRun(root));
    const handle = (await executor.submit({
      id: '06',
      panel: 'aux',
      title: 'remote step',
      command: 'python3 analysis/wheat-mads/mads_pipeline.py figures',
      outputs: ['out.txt'],
    })) as { pid: number };
    expect(handle.pid).toBe(4242);
    expect(await executor.poll()).toMatchObject({ state: 'running' });
    const cancelled = await executor.cancel();
    expect(cancelled.cancelled).toBe(true);
    expect(transport.calls.some((call) => call.argv.join(' ').includes('kill -TERM'))).toBe(true);
    expect(await executor.poll()).toMatchObject({ state: 'done', exit_code: 0 });
  });
});
