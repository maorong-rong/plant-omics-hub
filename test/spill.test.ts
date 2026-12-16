import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { finishResult, prepareRequest, resolveBodyBudget } from '../src/core/request.js';
import {
  formatSpillSummary,
  formatTsv,
  renderOrSpillTable,
  resolveSpillRoot,
  sanitizeLabel,
  writeResultFile,
} from '../src/core/spill.js';
import type { ToolDefinition } from '../src/core/types.js';
import { Native3Backend } from '../src/native3/backend.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'plantomics-spill-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('spill.ts：基础路径解析、安全校验与原子落盘', () => {
  it('resolveSpillRoot 优先级：显式参数 > PLANTOMICS_SPILL_DIR > 默认缓存根', () => {
    const base = makeTempDir();
    const explicit = path.join(base, 'explicit');
    const fromEnv = path.join(base, 'from-env');
    expect(resolveSpillRoot(explicit, { PLANTOMICS_SPILL_DIR: fromEnv })).toBe(path.resolve(explicit));
    expect(resolveSpillRoot(undefined, { PLANTOMICS_SPILL_DIR: fromEnv })).toBe(path.resolve(fromEnv));
    expect(resolveSpillRoot(undefined, {})).toContain(path.join('.cache', 'plantomics', 'results'));
  });

  it('非法 sourceId、空/危险 label、非法扩展名在写盘前拒绝', () => {
    const dir = makeTempDir();
    expect(() => writeResultFile({
      sourceId: 'Bad-Source', label: 'ok', ext: 'tsv', content: 'a\n', rootDir: dir,
    })).toThrow(InvalidArgumentError);
    expect(() => writeResultFile({
      sourceId: 'demo', label: '///...', ext: 'tsv', content: 'a\n', rootDir: dir,
    })).toThrow(InvalidArgumentError);
    expect(() => writeResultFile({
      sourceId: 'demo', label: 'ok', ext: 'exe' as never, content: 'a\n', rootDir: dir,
    })).toThrow(InvalidArgumentError);
    expect(readdirSync(dir)).toHaveLength(0);
  });

  it('label 清洗消除路径穿越，文件始终落在 <root>/<sourceId>/ 下且内容寻址幂等', () => {
    const dir = makeTempDir();
    expect(sanitizeLabel('../../etc/passwd')).toBe('etc-passwd');
    const first = writeResultFile({
      sourceId: 'demo',
      label: '../expr/PPRD_Soybean',
      ext: 'tsv',
      content: 'gene\tfpkm\nG1\t12.5\n',
      rows: 1,
      columns: ['gene', 'fpkm'],
      meta: { dataset: 'PPRD_Soybean' },
      rootDir: dir,
    });
    const second = writeResultFile({
      sourceId: 'demo',
      label: '../expr/PPRD_Soybean',
      ext: 'tsv',
      content: 'gene\tfpkm\nG1\t12.5\n',
      rows: 1,
      columns: ['gene', 'fpkm'],
      rootDir: dir,
    });

    expect(path.dirname(first.path)).toBe(path.join(dir, 'demo'));
    expect(first.path).toBe(second.path);
    expect(first.sha256).toBe(createHash('sha256').update('gene\tfpkm\nG1\t12.5\n', 'utf8').digest('hex'));
    expect(first.metaPath).toBeDefined();
    expect(existsSync(first.metaPath!)).toBe(true);
    const meta = JSON.parse(readFileSync(first.metaPath!, 'utf8')) as Record<string, unknown>;
    expect(meta.dataset).toBe('PPRD_Soybean');
    expect(meta.sha256).toBe(first.sha256);
    expect(meta.rows).toBe(1);
    expect(formatSpillSummary(first, { shownRows: 1, totalRows: 1 })).toContain(first.path);
  });

  it('formatTsv 规范化单元格内的制表符与换行，保证每行列数严格一致', () => {
    const tsv = formatTsv(
      ['gene_id', 'desc', 'tags'],
      [
        ['G1', 'line1\nline2\twith-tab', ['GO:0001', 'GO:0002']],
        ['G2', null, undefined],
      ],
    );
    const lines = tsv.replace(/\n$/, '').split('\n');
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.split('\t')).toHaveLength(3);
    }
    expect(lines[1]).toBe('G1\tline1 line2 with-tab\tGO:0001;GO:0002');
    expect(lines[2]).toBe('G2\t\t');
  });
});

describe('小 / 中 / 大三档结果分流与端到端 Native3 集成验证', () => {
  const HEADERS = ['gene_id', 'group', 'mean', 'pct', 'n_cells'] as const;

  function makeRows(count: number): Array<[string, string, string, string, number]> {
    return Array.from({ length: count }, (_, idx) => [
      `ZH01G${String(idx + 1).padStart(5, '0')}`,
      `CellType_${String((idx % 53) + 1).padStart(2, '0')}`,
      ((idx % 100) / 10).toFixed(2),
      (((idx * 7) % 100) / 100).toFixed(3),
      1000 + idx,
    ]);
  }

  it('小结果（5 行）：直接进上下文，零落盘，不创建任何文件', () => {
    const dir = makeTempDir();
    const rows = makeRows(5);
    const result = renderOrSpillTable({
      sourceId: 'demo',
      label: 'small-case',
      headers: HEADERS,
      rows,
      budgetBytes: 3000,
      lead: '小结果查询（5 行）',
      rootDir: dir,
    });
    expect(result.spilled).toBeUndefined();
    expect(result.shownRows).toBe(5);
    expect(result.totalRows).toBe(5);
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(3000);
    expect(result.text).toContain('ZH01G00001');
    expect(result.text).toContain('ZH01G00005');
    expect(readdirSync(dir)).toHaveLength(0);
  });

  it('中等结果（53 群单细胞表达 ~2.8 KB 与 180 行 ~9.5 KB）：在 4 KB 解锁预算与 16 KB 扩展预算下均完整进上下文、零落盘', () => {
    const dir = makeTempDir();
    // 53 行表约 2.7 KB：在旧 1408 B 死锁下必截断；解除死锁后默认 4 KB（约 3.5 KB 可用正文）可完整放进上下文
    const medium53 = renderOrSpillTable({
      sourceId: 'demo',
      label: 'medium-53',
      headers: HEADERS,
      rows: makeRows(53),
      budgetBytes: resolveBodyBudget(350, 4096),
      lead: '单基因 53 个细胞群表达汇总',
      rootDir: dir,
    });
    expect(medium53.spilled).toBeUndefined();
    expect(medium53.shownRows).toBe(53);
    expect(medium53.text).toContain('CellType_53');
    expect(readdirSync(dir)).toHaveLength(0);

    // 180 行表约 9.5 KB：在 16 KB 科研预算下同样整表进上下文、零落盘
    const medium180 = renderOrSpillTable({
      sourceId: 'demo',
      label: 'medium-180',
      headers: HEADERS,
      rows: makeRows(180),
      budgetBytes: resolveBodyBudget(350, 16384),
      lead: '中等规模多基因表达表（180 行）',
      rootDir: dir,
    });
    expect(medium180.spilled).toBeUndefined();
    expect(medium180.shownRows).toBe(180);
    expect(medium180.text).toContain('ZH01G00180');
    expect(readdirSync(dir)).toHaveLength(0);
  });

  it('大结果（2,000 行 ~80 KB 与 20,000 行 ~800 KB）：自动无损落盘 TSV，正文 ≤ 预算且含路径与 sha256', () => {
    const dir = makeTempDir();
    for (const total of [2_000, 20_000]) {
      const rows = makeRows(total);
      const out = renderOrSpillTable({
        sourceId: 'demo',
        label: `large-${total}`,
        headers: HEADERS,
        rows,
        budgetBytes: 2400,
        lead: `大结果查询（${total} 行）`,
        previewRows: 8,
        rootDir: dir,
        meta: { total_rows: total },
      });
      expect(out.spilled).toBeDefined();
      expect(out.totalRows).toBe(total);
      expect(out.shownRows).toBeGreaterThan(0);
      expect(out.shownRows).toBeLessThanOrEqual(8);
      expect(utf8Bytes(out.text)).toBeLessThanOrEqual(2400);
      expect(out.text).toContain(out.spilled!.path);
      expect(out.text).toContain(out.spilled!.sha256.slice(0, 16));

      // 读回落盘文件做无损性 & SHA-256 核验
      const raw = readFileSync(out.spilled!.path, 'utf8');
      const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
      expect(actualSha).toBe(out.spilled!.sha256);
      const lines = raw.trimEnd().split('\n');
      expect(lines).toHaveLength(total + 1);
      expect(lines[0]).toBe(HEADERS.join('\t'));
      expect(lines[total]).toContain(`ZH01G${String(total).padStart(5, '0')}`);
    }
  });

  it('端到端 Native3Backend.call()：小/中/大三档均无二次截断，内外双出处尾注同时完整保留', async () => {
    const dir = makeTempDir();
    const url = 'https://example.org/api/v1/expression?dataset=demo';
    const tool: ToolDefinition = {
      name: 'demo_tier_query',
      description: '模拟小/中/大三档返回的组学查询工具，用于端到端预算与落盘链路验证。',
      parameters: {
        type: 'object',
        properties: { rows: { type: 'integer', minimum: 1, maximum: 50000 } },
        required: ['rows'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const count = Number(args.rows);
        const prepared = prepareRequest({ url, sourceName: '演示组学库', presentation: { rows: count } });
        const res = { data: { count }, url, status: 200, durationMs: 12, attempts: 1 };
        // 按 ctx.maxBytes 给内层正文预留足够尾注空间（保守留 512 B 给内层 provenance）
        const innerMax = ctx.maxBytes ?? 4096;
        const table = renderOrSpillTable({
          sourceId: 'demo',
          label: `e2e-${count}`,
          headers: HEADERS,
          rows: makeRows(count),
          budgetBytes: Math.max(512, innerMax - 512),
          lead: `查询返回 ${count} 行`,
          rootDir: ctx.spillDir,
          meta: { request: prepared.request },
        });
        return finishResult({
          body: table.text,
          res,
          prepared,
          sourceId: 'demo',
          extra: 'schema=v2.2',
          maxBytes: ctx.maxBytes,
        });
      },
    };

    // 1) 默认 4 KB 预算：小结果（5 行）+ 中等结果（50 行 ~2.5 KB）均不落盘、双尾注完整
    const backend4k = new Native3Backend({
      toolset: { listTools: () => [tool], getTool: (n) => (n === tool.name ? tool : undefined) },
      version: 'test+svc.99',
      spillDir: dir,
    });

    const smallRes = await backend4k.call({ tool: 'demo_tier_query', arguments: { rows: 5 } });
    expect(smallRes.isError).toBe(false);
    expect(smallRes.meta.truncated).toBe(false);
    expect(utf8Bytes(smallRes.text)).toBeLessThanOrEqual(4096);
    expect(smallRes.text).toContain('源：演示组学库');
    expect(smallRes.text).toContain('native3｜release=test+svc.99');
    expect(smallRes.text).not.toContain('完整结果已落盘');

    const med50Res = await backend4k.call({ tool: 'demo_tier_query', arguments: { rows: 50 } });
    expect(med50Res.isError).toBe(false);
    expect(med50Res.meta.truncated).toBe(false);
    expect(utf8Bytes(med50Res.text)).toBeLessThanOrEqual(4096);
    expect(med50Res.text).toContain('ZH01G00050');
    expect(med50Res.text).toContain('源：演示组学库');
    expect(med50Res.text).toContain('native3｜release=test+svc.99');

    // 2) 扩展 16 KB 预算：中等大表（180 行 ~9.5 KB）直接完整进上下文；超大表（5,000 行）落盘且双尾注完整
    const backend16k = new Native3Backend({
      toolset: { listTools: () => [tool], getTool: (n) => (n === tool.name ? tool : undefined) },
      version: 'test+svc.99',
      maxRenderBytes: 16384,
      spillDir: dir,
    });

    const med180Res = await backend16k.call({ tool: 'demo_tier_query', arguments: { rows: 180 } });
    expect(med180Res.isError).toBe(false);
    expect(med180Res.meta.truncated).toBe(false);
    expect(utf8Bytes(med180Res.text)).toBeLessThanOrEqual(16384);
    expect(med180Res.text).toContain('ZH01G00180');
    expect(med180Res.text).toContain('源：演示组学库');
    expect(med180Res.text).toContain('native3｜release=test+svc.99');
    expect(med180Res.text).not.toContain('完整结果已落盘');

    const largeRes = await backend16k.call({ tool: 'demo_tier_query', arguments: { rows: 5000 } });
    expect(largeRes.isError).toBe(false);
    expect(largeRes.meta.truncated).toBe(false);
    expect(utf8Bytes(largeRes.text)).toBeLessThanOrEqual(16384);
    expect(largeRes.text).toContain('完整结果已落盘：');
    expect(largeRes.text).toContain('源：演示组学库');
    expect(largeRes.text).toContain('native3｜release=test+svc.99');

    const files = readdirSync(path.join(dir, 'demo')).filter((f) => f.endsWith('.tsv'));
    expect(files).toHaveLength(1);
    const dumped = readFileSync(path.join(dir, 'demo', files[0]!), 'utf8').trimEnd().split('\n');
    expect(dumped).toHaveLength(5001);
  });
});

describe('落盘边界', () => {
  it('最小预算精确扣除实际工具名和版本的 UTF-8 长度，传给内层的余额至少 2816 B', async () => {
    let budget: number | undefined;
    const tool: ToolDefinition = {
      name: 'demo_boundary_long', description: '测试预算边界', parameters: { type: 'object', properties: {} },
      async run(_, ctx) {
        budget = ctx.maxBytes;
        const url = 'https://example.org/';
        return finishResult({ body: 'a'.repeat(5000), prepared: prepareRequest({ url, sourceName: '测试' }),
          sourceId: 'test', res: { data: {}, url, status: 200, durationMs: 1, attempts: 1 } });
      },
    };
    const options = { version: '版本.1', toolset: { listTools: () => [tool], getTool: () => tool } };
    const args = { tool: tool.name, arguments: {} };
    const first = await new Native3Backend(options).call(args);
    const min = 2816 + first.meta.render_bytes - first.meta.body_bytes;
    expect(() => new Native3Backend({ ...options, maxRenderBytes: min - 1 })).toThrow(/最小预算/);
    const result = await new Native3Backend({ ...options, maxRenderBytes: min }).call(args);
    expect(budget).toBe(2816);
    expect(result.text).toContain('源：测试');
    expect(result.text).toContain('release=版本.1');
    expect(result.meta.truncated).toBe(false);
  });

  it('重用已打开的文件和元数据，隔离同内容的不同格式、请求和冲突字段', () => {
    const rootDir = makeTempDir();
    const input = { rootDir, sourceId: 'demo', label: '表达量', ext: 'tsv' as const, content: 'test',
      meta: { path: 'bad', sha256: 'bad', bytes: 0, rows: 999, request: 'A' } };
    const a = writeResultFile(input);
    const fd = openSync(a.path, 'r');
    const inode = statSync(a.path).ino;
    try {
      expect(writeResultFile(input)).toEqual(a);
      expect(statSync(a.path).ino).toBe(inode);
    } finally { closeSync(fd); }
    const b = writeResultFile({ ...input, ext: 'txt' });
    const c = writeResultFile({ ...input, meta: { request: 'B' } });
    expect(new Set([a.metaPath, b.metaPath, c.metaPath]).size).toBe(3);
    const meta = JSON.parse(readFileSync(a.metaPath!, 'utf8'));
    expect(meta).toMatchObject({ path: a.path, sha256: a.sha256, bytes: 4, request: 'A' });
    expect(meta).not.toHaveProperty('rows');
    writeFileSync(a.path, 'corrupt');
    expect(() => writeResultFile(input)).toThrow(/内容不符/);
    expect(readFileSync(a.path, 'utf8')).toBe('corrupt');
    expect(sanitizeLabel('CON.txt')).toBe('_CON.txt');
    expect(sanitizeLabel('a'.repeat(63) + '.b')).toBe('a'.repeat(63));
  });

  it('长单元格先检查全文，空表及无法容纳路径的情况不写盘', () => {
    const rootDir = makeTempDir();
    const input = { rootDir, sourceId: 'demo', label: 'long', headers: ['id'], budgetBytes: 8 };
    const rows = [['A'.repeat(5000)]];
    expect(utf8Bytes(renderOrSpillTable({ ...input, rows: [] }).text)).toBeLessThanOrEqual(8);
    expect(() => renderOrSpillTable({ ...input, rows })).toThrow(/预算/);
    expect(readdirSync(rootDir)).toEqual([]);
    const out = renderOrSpillTable({ ...input, rows, budgetBytes: 500, lead: '说明'.repeat(500) });
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(500);
    expect(out.text).toContain(out.spilled!.path);
    expect(out.text).toContain(out.spilled!.sha256.slice(0, 16));
    expect(readFileSync(out.spilled!.path, 'utf8')).toContain(rows[0]![0]);
    const complex = [['x\ty\nz'.repeat(200)]];
    const json = renderOrSpillTable({ ...input, rows: complex, budgetBytes: 500 });
    expect(JSON.parse(readFileSync(json.spilled!.path, 'utf8')).rows).toEqual(complex);
  });
});
