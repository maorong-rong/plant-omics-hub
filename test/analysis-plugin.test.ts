import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  type RunRecord,
  type StepRecord,
  EXTERNAL_TOOL_SPECS,
  PYTHON_PACKAGE_SPECS,
  checkEnvironment,
  estimateRunDuration,
  findRunDir,
  inspectStepForResume,
  planResume,
  readStatus,
  relocateDataPath,
  sha256File,
  verifyInputsUnchanged,
  verifyRun,
} from '../analysis/rice-mads/dsh-plugin/lib.js';
import { createHash } from 'node:crypto';

const CREATED: string[] = [];

afterEach(() => {
  for (const dir of CREATED.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  CREATED.push(dir);
  return dir;
}

function writeFile(file: string, content: string | Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const FIGURES: Record<string, string[]> = {
  figures15: [
    'fig1_thresholds.png',
    'fig2_chromosomes.png',
    'fig3_lengths.png',
    'fig4_structure.png',
    'fig5_homologs_ath.png',
  ],
  circos: ['fig6_circos.png'],
  expression: ['fig8_expression_heatmap.png', 'fig9_bar.png'],
  enrichment: ['fig11_enrichment.png'],
  figures611: ['fig7_synteny.png', 'fig10_ppi.png'],
};

const RECORDS: Array<[number, string]> = [
  [1, 'prepare'],
  [2, 'identify'],
  [3, 'tree'],
  [4, 'structure'],
  [5, 'homologs'],
  [6, 'figures15'],
  [7, 'synteny'],
  [8, 'circos'],
  [8, 'expression'],
  [9, 'ppi'],
  [10, 'enrichment'],
  [10, 'figures611'],
  [11, 'finalize'],
];

function pngHeader(width = 16, height = 16): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeFixture(options: { partial?: boolean } = {}): {
  repo: string;
  runDir: string;
  run: RunRecord;
} {
  const base = tempDir('analysis-plugin-');
  const repo = path.join(base, 'repo');
  const dataDir = path.join(base, 'data');
  const runId = '20260101-000000-abcdef';
  const runDir = path.join(dataDir, 'runs', runId);
  mkdirSync(path.join(repo, 'analysis', 'rice-mads', 'figures'), { recursive: true });
  mkdirSync(path.join(repo, 'analysis', 'rice-mads', 'results'), { recursive: true });
  mkdirSync(path.join(runDir, 'logs'), { recursive: true });

  const requested = options.partial ? new Set([3, 6]) : null;
  const steps: StepRecord[] = [];
  for (const [step, name] of RECORDS) {
    if (requested && !requested.has(step)) continue;
    const outputs = [
      {
        path: `analysis/rice-mads/results/step-${step}-${name}.tsv`,
        sha256: '',
        bytes: 0,
        change: 'created',
      },
    ];
    for (const figure of FIGURES[name] ?? []) {
      outputs.push({
        path: `analysis/rice-mads/figures/${figure}`,
        sha256: '',
        bytes: 0,
        change: 'rewritten',
      });
    }
    for (const output of outputs) {
      const file = path.join(repo, output.path);
      const content = /\.png$/.test(output.path) ? pngHeader() : `${step}/${name}\n`;
      writeFile(file, content);
      output.sha256 = sha256File(file);
      output.bytes = Buffer.byteLength(content);
    }
    const log = `logs/step-${String(step).padStart(2, '0')}-${name}.log`;
    writeFile(
      path.join(runDir, log),
      `# argv: python3 analysis/rice-mads/rice_pipeline.py ${name}\n` +
        `# cwd: ${repo}\n# started_at: 2026-01-01T00:00:00+08:00\n` +
        `[${name}] ok\n`,
    );
    steps.push({
      step,
      name,
      argv: ['python3', 'analysis/rice-mads/rice_pipeline.py', name],
      started_at: '2026-01-01T00:00:00+08:00',
      ended_at: '2026-01-01T00:00:01+08:00',
      seconds: 1,
      exit_code: 0,
      reused: false,
      outputs,
      log,
    });
  }

  const run: RunRecord = {
    schema_version: '1',
    run_id: runId,
    started_at: '2026-01-01T00:00:00+08:00',
    ended_at: '2026-01-01T00:01:00+08:00',
    wall_seconds: 60,
    git: { commit: 'deadbeef', branch: 'main', dirty: false },
    host: { hostname: 'test', cpus: 8, mem_gb: 16 },
    env: { python: '3.10.12', packages: {}, external: {}, node: '22' },
    inputs: [],
    steps,
    result: options.partial ? 'completed_with_warnings' : 'completed',
    failed_step: null,
    exit_code: 0,
    repo,
    data_dir: dataDir,
    runs_dir: path.join(dataDir, 'runs'),
    ...(options.partial ? { partial: true, requested_steps: '3,6' } : {}),
  };
  writeFile(path.join(runDir, 'run.json'), JSON.stringify(run, null, 2));
  return { repo, runDir, run };
}

function writeRun(runDir: string, run: RunRecord): void {
  writeFile(path.join(runDir, 'run.json'), JSON.stringify(run, null, 2));
}

describe('analysis_verify 硬判定', () => {
  it('完整 run：PASS / ready=true，图件 gate exit 0', () => {
    const { runDir } = makeFixture();
    const report = verifyRun(runDir);
    expect(report.verdict).toBe('PASS');
    expect(report.ready).toBe(true);
    expect(report.checks.figure_gate.ok).toBe(true);
    expect(report.checks.figure_gate.exit_code).toBe(0);
    expect(report.checks.figure_gate.expected).toBe(11);
  });

  it('任一步 exit_code != 0 -> FAIL 并点名步骤/退出码', () => {
    const { runDir, run } = makeFixture();
    const tree = run.steps.find((step) => step.name === 'tree');
    expect(tree).toBeDefined();
    tree!.exit_code = 7;
    writeRun(runDir, run);
    const report = verifyRun(runDir);
    expect(report.verdict).toBe('FAIL');
    expect(report.reasons.join('\n')).toContain('步骤 3 tree exit_code=7');
    expect(report.checks.steps.failed).toHaveLength(1);
    expect(report.checks.steps.failed[0]).toMatchObject({ step: 3, name: 'tree', exit_code: 7 });
    expect(report.steps.find((step) => step.step === 3)?.error_line).toBeTruthy();
  });

  it('run.json 缺字段 -> FAIL', () => {
    const { runDir, run } = makeFixture();
    delete (run as Partial<RunRecord>).env;
    writeRun(runDir, run);
    const report = verifyRun(runDir);
    expect(report.verdict).toBe('FAIL');
    expect(report.checks.run_json.missing_fields).toContain('env');
    expect(report.reasons.join('\n')).toContain('run.json 缺字段：env');
  });

  it('输出 sha256 对不上 -> FAIL', () => {
    const { repo, runDir } = makeFixture();
    writeFile(path.join(repo, 'analysis/rice-mads/results/step-1-prepare.tsv'), 'tampered\n');
    const report = verifyRun(runDir);
    expect(report.verdict).toBe('FAIL');
    expect(report.checks.outputs.mismatches).toHaveLength(1);
    expect(report.checks.outputs.mismatches[0]!.path).toBe(
      'analysis/rice-mads/results/step-1-prepare.tsv',
    );
  });

  it('图件 gate 缺图 -> FAIL 且 exit_code=1', () => {
    const { runDir, run } = makeFixture();
    const figures = run.steps.find((step) => step.name === 'figures15')!;
    figures.outputs = figures.outputs.filter((output) => !output.path.endsWith('fig2_chromosomes.png'));
    writeRun(runDir, run);
    const report = verifyRun(runDir);
    expect(report.verdict).toBe('FAIL');
    expect(report.checks.figure_gate.ok).toBe(false);
    expect(report.checks.figure_gate.exit_code).toBe(1);
    expect(report.checks.figure_gate.missing.map((item) => item.name)).toContain(
      'fig2_chromosomes.png',
    );
  });

  it('partial 运行即使各步都成功也不返回 ready', () => {
    const { runDir } = makeFixture({ partial: true });
    const report = verifyRun(runDir);
    expect(report.verdict).toBe('FAIL');
    expect(report.ready).toBe(false);
    expect(report.partial).toBe(true);
    expect(report.reasons.join('\n')).toContain('partial run');
    expect(report.checks.figure_gate.exit_code).toBe(0);
  });

  it('run_id 拒绝 "." / ".."（路径穿越）', () => {
    expect(() => findRunDir('..', ['/tmp'])).toThrow('run_id 不合法');
    expect(() => findRunDir('.', ['/tmp'])).toThrow('run_id 不合法');
  });

  it('运行中（result=null）-> FAIL，不会被当成 ready', () => {
    const { runDir, run } = makeFixture();
    run.result = null;
    run.ended_at = null;
    run.wall_seconds = null;
    writeRun(runDir, run);
    const report = verifyRun(runDir);
    expect(report.verdict).toBe('FAIL');
    expect(report.reasons.join('\n')).toContain('run 尚未结束');
  });
});

describe('analysis_status 只读投影', () => {
  it('运行中能从 M1 日志判断当前步并给出耗时/末 N 行', () => {
    const { runDir, run } = makeFixture();
    // 模拟：tree 已记录完成，figures15 已建日志但尚未写回 run.json。
    run.steps = run.steps.filter((step) => step.step === 3);
    run.result = null;
    run.ended_at = null;
    run.wall_seconds = null;
    run.started_at = new Date(Date.now() - 5000).toISOString();
    writeRun(runDir, run);
    writeFile(
      path.join(runDir, 'logs', 'step-06-figures15.log'),
      `# argv: python3 analysis/rice-mads/rice_pipeline.py --data-dir ${run.data_dir} figures15\n` +
        `# cwd: ${run.repo}\n# started_at: ${new Date(Date.now() - 1000).toISOString()}\n` +
        'fig1 start\nfig2 start\n',
    );
    const status = readStatus(runDir, { logLines: 2 });
    expect(status.state).toBe('running');
    expect(status.current_step?.step).toBe(6);
    expect(status.current_step?.name).toBe('figures15');
    expect(status.steps.map((step) => step.name)).toEqual(['tree']);
    expect(status.last_log_lines).toEqual(['fig1 start', 'fig2 start']);
    expect(status.elapsed_seconds).toBeGreaterThan(0);
  });
});


describe('analysis_resume 续跑计划', () => {
  it('partial run：第 6 步失败 -> 从 6 续，复用第 3 步', () => {
    const { runDir, run } = makeFixture({ partial: true });
    const figures = run.steps.find((step) => step.name === 'figures15')!;
    figures.exit_code = 1;
    writeRun(runDir, run);
    const plan = planResume(runDir);
    expect(plan.requested_steps).toEqual([3, 6]);
    expect(plan.from_step).toBe(6);
    expect(plan.remaining_steps).toEqual([6]);
    expect(plan.reused_steps).toEqual([3]);
    expect(plan.skipped_incomplete_steps).toEqual([]);
  });

  it('from_step 显式指定时从该步起，之前的完成步仍复用', () => {
    const { runDir, run } = makeFixture({ partial: true });
    run.steps = [];
    writeRun(runDir, run);
    const plan = planResume(runDir, { fromStep: 3 });
    expect(plan.from_step).toBe(3);
    expect(plan.remaining_steps).toEqual([3, 6]);
    expect(plan.reused_steps).toEqual([]);
  });

  it('已完成 step 产物 sha256 不符 -> 不算完成', () => {
    const { repo, runDir, run } = makeFixture({ partial: true });
    writeFile(path.join(repo, 'analysis/rice-mads/figures/fig4_structure.png'), 'tampered');
    const status = inspectStepForResume(run, 6);
    expect(status.complete).toBe(false);
    expect(status.problems.join('\n')).toContain('sha256 不符');
  });

  it('请求步骤都完成时拒绝“无需续跑”', () => {
    const { runDir } = makeFixture({ partial: true });
    expect(() => planResume(runDir)).toThrow('无需续跑');
  });

  it('原 run 输入 sha256 变了 -> verifyInputsUnchanged 报具体文件', () => {
    const { runDir, run } = makeFixture();
    const input = path.join(path.dirname(runDir), 'input.txt');
    writeFile(input, 'v1\n');
    run.inputs = [{ path: input, sha256: sha256File(input), bytes: 3 }];
    writeRun(runDir, run);
    expect(verifyInputsUnchanged(run).ok).toBe(true);
    writeFile(input, 'v2-changed\n');
    const check = verifyInputsUnchanged(run);
    expect(check.ok).toBe(false);
    expect(check.mismatches[0]).toMatchObject({ reason: 'sha256 已变' });
  });

  it('run.json 没有 inputs 记录时给出说明但不假报已变', () => {
    const { run } = makeFixture();
    const check = verifyInputsUnchanged(run);
    expect(check.ok).toBe(true);
    expect(check.note).toContain('没有记录输入哈希');
  });
});

function makeEnvFixture(): {
  repo: string;
  data: string;
  proteome: string;
  manifest: string;
} {
  const base = tempDir('analysis-env-');
  const repo = path.join(base, 'repo');
  const data = path.join(base, 'data');
  const proteome = path.join(data, 'proteome.fa');
  const hmm = path.join(data, 'refs', 'PF00319.hmm');
  const ath = path.join(data, 'refs', 'AT.pep.fa');
  const gff = path.join(data, 'raw', 'rice.gff3.gz');
  writeFile(proteome, '>Os01g0100100\nMADS\n');
  writeFile(hmm, 'HMMER3/f\nNAME  SRF-TF\nACC   PF00319.25;\n');
  writeFile(ath, '>AT1G01010\nMADS\n');
  writeFile(gff, '##gff-version 3\n');
  writeFile(path.join(repo, 'analysis/rice-mads/refs/arora2007.genes.json'), '[]\n');
  writeFile(path.join(repo, 'analysis/rice-mads/run_all.sh'), '#!/usr/bin/env bash\n');
  writeFile(path.join(repo, 'dist/mcp/cli.js'), '// fake\n');
  const md5 = (file: string): string =>
    createHash('md5').update(readFileSync(file)).digest('hex');
  const manifest = path.join(repo, 'analysis/rice-mads/manifest.json');
  const parsed = {
    schema_version: '1.0',
    inputs: {
      proteome: { path: proteome, sha256: sha256File(proteome), bytes: readFileSync(proteome).length, species: 'oryza_sativa' },
      PF00319: { path: hmm, sha256: sha256File(hmm), bytes: readFileSync(hmm).length, md5: md5(hmm), accession: 'PF00319.25', name: 'SRF-TF' },
      arabidopsis_proteome: { path: ath, sha256: sha256File(ath) },
      gff3: { bytes: readFileSync(gff).length, md5: md5(gff) },
    },
  };
  writeFile(manifest, JSON.stringify(parsed));
  return { repo, data, proteome, manifest };
}

function fakeProbes() {
  return {
    probeTools: () =>
      EXTERNAL_TOOL_SPECS.map((spec) => ({
        name: spec.name,
        label: spec.label,
        steps: spec.steps,
        present: true,
        path: `/usr/bin/${spec.name}`,
        version: '1.0',
        ok: true,
        error: null,
      })),
    probePython: () => ({
      python: '3.10.12',
      path: '/usr/bin/python3',
      error: null,
      packages: PYTHON_PACKAGE_SPECS.map((spec) => ({
        name: spec.name,
        steps: spec.steps,
        present: true,
        version: '1.0',
        ok: true,
        error: null,
      })),
    }),
    probeOtherTools: () => [],
    probeFont: () => ({ checked: true, present: true, matched: 'ArialMT', error: null }),
    estimate: {
      available: true,
      complete: false,
      runs_scanned: 1,
      runs_matched: 1,
      records_expected: 13,
      records_covered: 1,
      estimated_seconds: 10,
      estimated_human: '10 秒',
      per_record_seconds: {},
      per_step_seconds: {},
      text: '先验不完整：1 个历史 run 覆盖 1/13 条命令',
    },
  };
}

describe('analysis_check_env 只读自检', () => {
  it('工具/包/输入齐全 -> READY，summary 是人能读的一句话', () => {
    const { repo, data } = makeEnvFixture();
    const report = checkEnvironment({
      repoRoot: repo,
      dataDir: data,
      species: 'oryza_sativa',
      family: 'PF00319',
      ...fakeProbes(),
    });
    expect(report.ok).toBe(true);
    expect(report.verdict).toBe('READY');
    expect(report.summary).toContain('环境就绪');
    expect(report.external_tools).toHaveLength(5);
    expect(report.python_packages).toHaveLength(6);
    expect(report.inputs.filter((item) => item.status === 'ok')).toHaveLength(5);
  });

  it('输入 sha256 不符 -> 报具体文件与受影响步骤', () => {
    const { repo, data, proteome } = makeEnvFixture();
    writeFile(proteome, '>Os01g0100100\nTAMPERED\n');
    const report = checkEnvironment({
      repoRoot: repo,
      dataDir: data,
      species: 'oryza_sativa',
      family: 'PF00319',
      ...fakeProbes(),
    });
    expect(report.ok).toBe(false);
    expect(report.problems.join('\n')).toContain('sha256 不符');
    expect(report.problems.join('\n')).toContain('步骤 2 identify、步骤 3 tree 会失败');
    expect(report.step_impacts.map((item) => item.name)).toContain('proteome');
  });

  it('干净环境不抛栈：缺工具/包/目录时 summary 仍是可读句子', () => {
    const { repo } = makeEnvFixture();
    const report = checkEnvironment({
      repoRoot: repo,
      dataDir: '/tmp/m2b-does-not-exist',
      species: 'oryza_sativa',
      family: 'PF00319',
      probeTools: () =>
        EXTERNAL_TOOL_SPECS.map((spec) => ({
          name: spec.name,
          label: spec.label,
          steps: spec.steps,
          present: false,
          path: null,
          version: null,
          ok: false,
          error: '不在 PATH 中',
        })),
      probePython: () => ({
        python: null,
        path: null,
        error: 'python3 不在 PATH 中',
        packages: PYTHON_PACKAGE_SPECS.map((spec) => ({
          name: spec.name,
          steps: spec.steps,
          present: false,
          version: null,
          ok: false,
          error: 'python3 不在 PATH 中',
        })),
      }),
      probeOtherTools: () => [],
      probeFont: () => ({ checked: false, present: null, matched: null, error: 'no fc-match' }),
      estimate: { available: false, complete: false, text: '无先验', runs_scanned: 0, runs_matched: 0, records_expected: 13, records_covered: 0, estimated_seconds: null, estimated_human: null, per_record_seconds: {}, per_step_seconds: {} },
    });
    expect(report.ok).toBe(false);
    expect(report.summary.startsWith('环境未就绪')).toBe(true);
    expect(report.summary).toContain('步骤 3 tree 会失败');
    expect(report.summary).not.toContain('    at ');
    expect(report.input_check_skipped).toBe(true);
  });
});

describe('耗时先验', () => {
  it('按同一 data_dir 的历史 run 取非复用步耗时中位数，覆盖率不足时明确说“不是完整预计”', () => {
    const base = tempDir('analysis-estimate-');
    const data = path.join(base, 'data');
    mkdirSync(data, { recursive: true });
    const runsRoot = path.join(data, 'runs');
    for (const [id, second] of [['r1', 10], ['r2', 20]] as const) {
      const runDir = path.join(runsRoot, id);
      mkdirSync(runDir, { recursive: true });
      const run = {
        run_id: id,
        data_dir: data,
        steps: [
          { step: 3, name: 'tree', seconds: second, exit_code: 0, reused: false },
          { step: 6, name: 'figures15', seconds: 99, exit_code: 0, reused: true },
        ],
      };
      writeFile(path.join(runDir, 'run.json'), JSON.stringify(run));
    }
    const estimate = estimateRunDuration({ runsRoot, dataDir: data });
    expect(estimate.available).toBe(true);
    expect(estimate.complete).toBe(false);
    expect(estimate.estimated_seconds).toBe(15);
    expect(estimate.text).toContain('先验不完整');
    expect(estimate.text).toContain('1/13');
  });
});


describe('check_env 输入路径映射', () => {
  it('manifest 的历史绝对路径不在本次 data_dir 下 -> 按 refs/proteome 标记映射到 data_dir', () => {
    const base = tempDir('analysis-relocate-');
    const data = path.join(base, 'data');
    const hmm = path.join(data, 'refs', 'PF00319.hmm');
    writeFile(hmm, 'HMMER3/f\n');
    expect(relocateDataPath('/old/machine/rice/refs/PF00319.hmm', data)).toBe(hmm);
    expect(relocateDataPath(path.join(data, 'refs', 'PF00319.hmm'), data)).toBe(hmm);
  });
});

describe('M5 出版级图件 QC 联动（analysis_verify 不返回 ready）', () => {
  const QC_SCRIPT = [
    'import json, sys',
    'out = sys.argv[sys.argv.index("--json") + 1]',
    'pdf = sys.argv[-1]',
    'rule = "text_text"',
    'counts = {"text_text": 1, "text_graphic": 0, "out_of_bounds": 0, "min_font": 0, "total": 1}',
    'report = {"schema": "figure-qc/1", "verdict": "FAIL", "counts": counts,',
    '  "thresholds": {"text_overlap": 0.15, "graphic_overlap": 0.15, "min_pt": 7.0, "top_n": 20},',
    '  "files": [{"path": pdf, "verdict": "FAIL", "counts": counts, "facts": {"min_pt": 7.0},',
    '    "findings": [{"rule": rule, "page": 1, "bbox": [10, 20, 60, 30], "fraction": 0.62,',
    '      "texts": ["overlap A", "overlap B"], "message": "text \'overlap A\' overlaps text \'overlap B\'"}],',
    '    "truncated": 0}], "errors": []}',
    'open(out, "w", encoding="utf-8").write(json.dumps(report))',
    'sys.exit(1)',
    '',
  ].join('\n');

  function addPdfFigure(repo: string, runDir: string, run: RunRecord): void {
    const file = path.join(repo, 'analysis/rice-mads/figures/fig2.pdf');
    writeFile(file, '%PDF-1.4\n% fake pdf for the wiring test\n');
    const figures = run.steps.find((step) => step.name === 'figures15')!;
    figures.outputs.push({
      path: 'analysis/rice-mads/figures/fig2.pdf',
      sha256: sha256File(file),
      bytes: Buffer.byteLength(readFileSync(file)),
    } as never);
    writeRun(runDir, run);
  }

  it('PDF 图件 QC FAIL -> analysis_verify FAIL / ready=false，并带定位信息', () => {
    const { repo, runDir, run } = makeFixture();
    addPdfFigure(repo, runDir, run);
    const script = path.join(tempDir('fake-qc-'), 'qc.py');
    writeFile(script, QC_SCRIPT);
    const report = verifyRun(runDir, { repoRoot: repo, script });
    expect(report.verdict).toBe('FAIL');
    expect(report.ready).toBe(false);
    expect(report.checks.figure_gate.ok).toBe(false);
    expect(report.checks.figure_gate.publication).toMatchObject({ applicable: true, ok: false, verdict: 'FAIL' });
    expect(report.checks.figure_gate.publication.findings[0]).toMatchObject({ rule: 'text_text', page: 1 });
    expect(report.reasons.join('\n')).toContain('图件出版级 QC FAIL');
  });

  it('没有 PDF 图件时不做几何判定（applicable=false，不改变原有 PASS 语义）', () => {
    const { repo, runDir } = makeFixture();
    const report = verifyRun(runDir, { repoRoot: repo });
    expect(report.verdict).toBe('PASS');
    expect(report.checks.figure_gate.publication).toMatchObject({ applicable: false, ok: true });
  });

  it('PDF 存在但 QC 脚本缺失 -> FAIL，不假装通过', () => {
    const { repo, runDir, run } = makeFixture();
    addPdfFigure(repo, runDir, run);
    const report = verifyRun(runDir, {
      repoRoot: repo,
      script: path.join(repo, 'analysis/figure_qc/does-not-exist.py'),
    });
    expect(report.verdict).toBe('FAIL');
    expect(report.checks.figure_gate.publication).toMatchObject({
      ok: false,
      applicable: true,
      error: 'FIGURE_QC_MISSING',
    });
  });
});
