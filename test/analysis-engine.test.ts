import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  PARAMETER_CLASSES,
  applyParamEnv,
  checkpointAt,
  normalizeStepIds,
  parameterSnapshot,
  parseSteps,
  selectSteps,
  validateParams,
} from '../analysis/engine/lib.js';

const ENGINE_DIR = new URL('../analysis/engine/', import.meta.url);

function read(relative: string): string {
  return readFileSync(new URL(relative, ENGINE_DIR), 'utf8');
}

function readJson(relative: string): Record<string, unknown> {
  return JSON.parse(read(relative));
}

const FAMILIES = [
  'wheat-mads',
  'rice-mads',
  'wheat-wrky',
  'strawberry-2x',
  'strawberry-8x',
] as const;

function wheatParams(): Record<string, unknown> {
  return readJson('families/wheat-mads.json');
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe('engine 参数 schema', () => {
  it('五套参数文件都能过校验', () => {
    for (const family of FAMILIES) {
      const result = validateParams(readJson(`families/${family}.json`));
      expect(result.errors, `${family}: ${result.errors.join('; ')}`).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it('示例对照参数文件也能过校验', () => {
    const result = validateParams(readJson('examples/params-alt-wheat.json'));
    expect(result.ok).toBe(true);
  });

  it('缺一类参数就报错，不拿默认值兜住', () => {
    const params = clone(wheatParams()) as { parameters: Record<string, unknown> };
    delete params.parameters.typing;
    const result = validateParams(params);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('缺少参数类 parameters.typing');
  });

  it('非法值与越界值都报错', () => {
    const params = clone(wheatParams()) as {
      parameters: { synteny: Record<string, unknown>; batch: Record<string, unknown> };
    };
    params.parameters.synteny.window_bp = 0;
    params.parameters.batch.expression = 0;
    const result = validateParams(params);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('parameters.synteny.window_bp=0');
    expect(result.errors.join('\n')).toContain('parameters.batch.expression=0');
  });

  it('主阈值不在阈值列表里要报错', () => {
    const params = clone(wheatParams()) as {
      parameters: { hmm: Record<string, unknown> };
    };
    params.parameters.hmm.primary = '1e-3';
    const result = validateParams(params);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('不在 thresholds 里');
  });

  it('拼错的参数名报错而不是静默忽略', () => {
    const params = clone(wheatParams()) as {
      parameters: { tree: Record<string, unknown> };
    };
    params.parameters.tree.timeout_second = 60;
    const result = validateParams(params);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('未知参数 parameters.tree.timeout_second');
  });

  it('wired 家族写 custom 分型规则会被门禁拦住', () => {
    const params = clone(wheatParams()) as {
      parameters: { typing: Record<string, unknown> };
    };
    params.parameters.typing.rule = 'custom';
    const result = validateParams(params);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('parameters.typing.rule="custom"');
  });

  it('recorded_only 只警告，不把未接线说成已接线', () => {
    const params = clone(wheatParams()) as {
      wiring: Record<string, string>;
    };
    params.wiring.batch = 'recorded_only';
    const result = validateParams(params);
    expect(result.ok).toBe(true);
    expect(result.warnings.join('\n')).toContain('wiring.batch=recorded_only');
  });

  it('参数快照只带可追溯字段', () => {
    const snapshot = parameterSnapshot(wheatParams() as Record<string, unknown>);
    expect(snapshot.family).toBe('MADS-box');
    expect(snapshot.parameters).toBeTruthy();
    expect(snapshot).not.toHaveProperty('data_dir');
  });
});

describe('engine 步骤表', () => {
  it('解析四列步骤表，保留注释外的全部行', () => {
    const steps = parseSteps(read('steps/wheat-mads.tsv'));
    expect(steps).toHaveLength(13);
    expect(steps[0]).toMatchObject({
      id: '01',
      panel: '1',
      title: '鉴定（PF00319 三阈值 + K-box 分型）',
    });
    expect(steps[0].command).toContain('mads_pipeline.py');
  });

  it('第 5 列的输出被解析，四列步骤表默认没有输出', () => {
    const withOutputs = parseSteps(read('steps/wheat-mads.tsv'));
    const figures = withOutputs.find((step) => step.id === '06');
    expect(figures?.outputs).toHaveLength(5);
    expect(figures?.outputs[0]).toMatch(/fig1_identification\.png$/);

    const legacy = parseSteps(
      [
        '01\t1\t鉴定\tpython3 a.py --data-dir "$DATA" identify',
        '02\t2\t建树\tpython3 a.py --data-dir "$DATA" tree',
      ].join('\n'),
    );
    expect(legacy[0].outputs).toEqual([]);
  });

  it('坏步骤表直接报错（少于 4 列 / step_id 重复）', () => {
    expect(() => parseSteps('01\t1\t标题')).toThrow(/不足 4 列/);
    expect(() =>
      parseSteps('01\t1\tA\techo a\n01\t1\tB\techo b'),
    ).toThrow(/step_id 重复/);
  });

  it('--only 只过滤，不改变步骤表原顺序', () => {
    const steps = parseSteps(read('steps/wheat-mads.tsv'));
    const only = selectSteps(steps, '06,01');
    expect(only.map((step) => step.id)).toEqual(['01', '06']);
    expect(() => selectSteps(steps, '99')).toThrow(/没有 99/);
    expect(normalizeStepIds('6')).toEqual(['06']);
  });

  it('换一份步骤表就换执行顺序，引擎不用改', () => {
    const a = parseSteps(read('examples/order-a.tsv'));
    const b = parseSteps(read('examples/order-b.tsv'));
    expect(a.map((step) => step.panel)).toEqual(b.map((step) => step.panel));
    expect(a.map((step) => step.command)).not.toEqual(b.map((step) => step.command));
    expect(a[0].command).toContain("'A");
    expect(b[0].command).toContain("'C");
  });
});

describe('engine 运行环境与检查点', () => {
  it('参数文件与 DATA 注入子进程环境', () => {
    const params = wheatParams();
    const env = applyParamEnv(params, '/tmp/params.json', '/tmp/data', { PATH: '/bin' });
    expect(env.PLANTOMICS_PARAMS_FILE).toBe('/tmp/params.json');
    expect(env.PLANTOMICS_REQUIRE_PARAMS).toBe('1');
    expect(env.DATA).toBe('/tmp/data');
    expect(env.PLANTOMICS_FAMILY).toBe('MADS-box');
    expect(env.PATH).toBe('/bin');
  });

  it('检查点按步骤 id 命中', () => {
    expect(checkpointAt('06', ['01', '06'])).toBe('06');
    expect(checkpointAt('05', ['01', '06'])).toBeNull();
    expect(checkpointAt('05', undefined)).toBeNull();
  });
});

describe('parameter-ledger', () => {
  const ledger = read('parameter-ledger.tsv').trim().split('\n');
  const [header, ...rows] = ledger;

  it('表头与行都完整，六类判断全部在账本里', () => {
    expect(header.split('\t')).toEqual([
      'class_no',
      'class',
      'parameter',
      'default',
      'unit',
      'allowed_range',
      'provenance',
      'affects_steps',
      'consumer',
      'impact_when_changed',
    ]);
    expect(rows.length).toBeGreaterThanOrEqual(18);
    const classes = new Set(rows.map((row) => row.split('\t')[0]));
    expect([...classes].sort()).toEqual(['1', '2', '3', '4', '5', '6']);
  });

  it('每行都有默认值 / 范围 / 出处 / 影响步骤', () => {
    for (const row of rows) {
      const fields = row.split('\t');
      expect(fields).toHaveLength(10);
      for (const index of [3, 5, 6, 7]) {
        expect(fields[index].trim(), row).not.toBe('');
      }
    }
  });

  it('出处指向仓内真实文件，并带基线 commit 行号', () => {
    for (const row of rows) {
      const provenance = row.split('\t')[6];
      for (const item of provenance.split(';')) {
        const match = item.trim().match(/^(analysis\/[^:]+):(\d+(?:-\d+)?)@([0-9a-f]{7,40})$/);
        expect(match, item).not.toBeNull();
        expect(() => readFileSync(new URL(`../../${match![1]}`, ENGINE_DIR))).not.toThrow();
      }
    }
  });
});
