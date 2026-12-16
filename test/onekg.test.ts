import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import type { Fetcher, ToolContext, ToolDefinition } from '../src/core/types.js';
import {
  cacheForDir,
  ONEKG_RELEASE,
  OnekgCacheNotReadyError,
  readOnekgIndex,
  type OnekgAccession,
  type OnekgGene,
} from '../src/sources/onekg/cache.js';
import {
  buildOnekgIndex,
  parseAccessionsHtml,
  parseGffGeneLine,
} from '../src/sources/onekg/index-build.js';
import { manifest } from '../src/sources/onekg/manifest.js';
import { validateProbe } from '../src/sources/onekg/probe.js';
import { createOnekgTools, normalizeChrom, normalizeGeneId } from '../src/sources/onekg/tools.js';

const ACCESSIONS: OnekgAccession[] = [
  {
    id: 88, name: 'CYR', cs_number: 'CS76790', latitude: 47.4, longitude: 0.683333,
    collector: 'Valerie Le Corre', admixture_group: 'Western Europe', seq_by: 'Monsanto',
  },
  {
    id: 108, name: 'LDV-18', cs_number: 'CS77013', latitude: 48.5167, longitude: -4.06667,
    collector: 'Valerie Le Corre', admixture_group: 'Western Europe', seq_by: 'Monsanto',
  },
  {
    id: 139, name: 'Bön 1', cs_number: 'CS76715', latitude: 62.8794, longitude: 18.4473,
    collector: null, admixture_group: 'Admixed', seq_by: 'Monsanto',
  },
];

const GENES: OnekgGene[] = [
  { id: 'AT1G01010', name: 'NAC001', chrom: '1', start: 50, end: 250, strand: '+' },
  { id: 'AT1G01020', name: 'ARV1', chrom: '1', start: 260, end: 600, strand: '-' },
];

interface SyntheticOptions {
  variants?: Array<[number, number]>;
  accessions?: OnekgAccession[];
  genes?: OnekgGene[] | null;
}

/**
 * 在临时目录里写一个**合成**索引（5 条以内位点，不是 1001G 数据）。
 * 真实索引由 `npm run onekg:index` 从本地缓存的矩阵生成。
 */
function syntheticCache(options: SyntheticOptions = {}): string {
  const variants = options.variants ?? [[100, 0], [200, 1], [300, 2], [400, 1], [500, 3]];
  const accessions = options.accessions ?? ACCESSIONS;
  const genes = options.genes === undefined ? GENES : options.genes;
  const dir = mkdtempSync(path.join(tmpdir(), 'onekg-cache-'));
  const n = variants.length;

  const positions = Buffer.alloc(n * 4);
  const counts = Buffer.alloc(n * 2);
  variants.forEach(([position, count], index) => {
    positions.writeInt32LE(position, index * 4);
    counts.writeUInt16LE(count, index * 2);
  });
  writeFileSync(path.join(dir, ONEKG_RELEASE.index.positions), positions);
  writeFileSync(path.join(dir, ONEKG_RELEASE.index.altCounts), counts);

  const chrRegions: Record<string, { chrom: string; start: number; end: number }> = {
    '1': { chrom: '1', start: 0, end: n },
  };
  for (const chrom of ['2', '3', '4', '5']) chrRegions[chrom] = { chrom, start: n, end: n };

  writeFileSync(path.join(dir, ONEKG_RELEASE.index.accessions), JSON.stringify({
    version: 1,
    source_url: ONEKG_RELEASE.accessions.url,
    sha256: ONEKG_RELEASE.accessions.sha256,
    bytes: ONEKG_RELEASE.accessions.bytes,
    accessions,
  }));
  if (genes && genes.length > 0) {
    writeFileSync(path.join(dir, ONEKG_RELEASE.index.genes), JSON.stringify({
      version: 1,
      source_url: ONEKG_RELEASE.gff.url,
      sha256: ONEKG_RELEASE.gff.sha256,
      bytes: ONEKG_RELEASE.gff.bytes,
      release: ONEKG_RELEASE.gff.version,
      genes,
    }));
  }
  writeFileSync(path.join(dir, ONEKG_RELEASE.index.meta), JSON.stringify({
    version: 1,
    dataset: '1001_SNP_MATRIX',
    release: 'v3.1',
    source_url: ONEKG_RELEASE.matrix.url,
    source_sha256: ONEKG_RELEASE.matrix.sha256,
    source_bytes: ONEKG_RELEASE.matrix.bytes,
    hdf5_md5: ONEKG_RELEASE.matrix.hdf5_md5,
    hdf5_bytes: ONEKG_RELEASE.matrix.hdf5_bytes,
    accessions_url: ONEKG_RELEASE.accessions.url,
    accessions_sha256: ONEKG_RELEASE.accessions.sha256,
    accessions_bytes: ONEKG_RELEASE.accessions.bytes,
    gff_url: genes && genes.length > 0 ? ONEKG_RELEASE.gff.url : null,
    gff_sha256: genes && genes.length > 0 ? ONEKG_RELEASE.gff.sha256 : null,
    gff_bytes: genes && genes.length > 0 ? ONEKG_RELEASE.gff.bytes : null,
    n_variants: n,
    n_accessions: accessions.length,
    chr_regions: chrRegions,
    positions_bytes: n * 4,
    alt_counts_bytes: n * 2,
    genes: Boolean(genes && genes.length > 0),
    n_genes: genes?.length ?? 0,
    built_at: '2026-11-24T00:00:00.000Z',
    matrix_value_note: 'synthetic test index',
  }));
  return dir;
}

const NO_HTTP: Fetcher = (async () => {
  throw new Error('onekg 工具不应联网');
}) as Fetcher;

function context(): ToolContext {
  return { http: NO_HTTP };
}

function tool(name: string, cacheRoot: string): ToolDefinition {
  const found = createOnekgTools({ cacheRoot, expectedSha256: null }).find((item) => item.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

async function run(name: string, cacheRoot: string, args: Record<string, unknown>) {
  return (tool(name, cacheRoot)).run(args, context());
}

describe('1001G 工具 schema 与 manifest', () => {
  it('三个工具都以 onekg_ 开头，parameters 是 object 且禁止额外参数', () => {
    const tools = createOnekgTools();
    expect(tools.map((item) => item.name)).toEqual(['onekg_variants', 'onekg_accessions', 'onekg_accession']);
    for (const item of tools) {
      expect(item.name.startsWith('onekg_')).toBe(true);
      expect(item.name.length).toBeLessThanOrEqual(43);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(80);
    }
  });

  it('manifest：T2、拟南芥单物种、许可照录、AraGWAS 非独立证据', () => {
    expect(manifest.id).toBe('onekg');
    expect(manifest.tier).toBe('T2');
    expect(manifest.species).toEqual(['Arabidopsis thaliana']);
    expect(manifest.services).toEqual(['variant', 'sample-meta']);
    expect(manifest.apiBase).toBe('https://1001genomes.org');
    expect(manifest.probe.path).toContain('/data/GMI-MPI/releases/v3.1/README');
    expect(manifest.network).toBe('direct');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('redistributed or repackaged without permission from MPI');
    expect(caveats).toContain('AraGWAS');
    expect(caveats).toContain('不是互相独立的证据');
    expect(caveats).toContain('不做镜像');
    expect(caveats).toContain('REF/ALT');
  });

  it('probe：只接受 1001G v3.1 README 文本', () => {
    expect(() => validateProbe('1001genomes_snp-short-indel_only_ACGTN.vcf.gz (VCF)')).not.toThrow();
    expect(() => validateProbe('<html>login</html>')).toThrow(/README/);
    expect(() => validateProbe({ ok: true })).toThrow(/非字符串/);
  });
});

describe('1001G 索引解析器', () => {
  it('parseAccessionsHtml：8 列、HTML 实体、数字经纬度', () => {
    const html = readFileSync('src/sources/onekg/fixtures/accessions-excerpt.html', 'utf8');
    const rows = parseAccessionsHtml(html);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ id: 88, name: 'CYR', admixture_group: 'Western Europe' });
    expect(rows[2]?.name).toBe('Bön 1');
    expect(rows[2]?.collector).toBeNull();
    expect(rows[2]?.latitude).toBeCloseTo(62.8794);
    expect(rows[1]?.longitude).toBeCloseTo(-4.06667);
  });

  it('parseGffGeneLine：只收 Chr1–5 的 gene，跳过 Mt', () => {
    const lines = readFileSync('src/sources/onekg/fixtures/genes-excerpt.gff3', 'utf8').split('\n');
    const genes = lines.map(parseGffGeneLine).filter((gene): gene is OnekgGene => gene !== null);
    expect(genes.map((gene) => gene.id)).toEqual(['AT1G01010', 'AT1G01020', 'AT1G01030']);
    expect(genes[0]).toMatchObject({ name: 'NAC001', chrom: '1', start: 3631, end: 5899, strand: '+' });
    expect(parseGffGeneLine('##gff-version 3')).toBeNull();
    expect(parseGffGeneLine(lines[6] as string)).toBeNull();
  });

  it('readOnekgIndex 拒绝与代码登记不一致的矩阵 sha256', async () => {
    const dir = syntheticCache();
    await expect(readOnekgIndex(cacheForDir(dir), 'deadbeef')).rejects.toThrow(/sha256/);
  });

  it('`onekg:index` 缺矩阵时明确报缓存缺失，不偷偷返回空表', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'onekg-empty-'));
    await expect(buildOnekgIndex({ dir, requireManifest: false })).rejects.toBeInstanceOf(OnekgCacheNotReadyError);
  });

  it('normalizeChrom / normalizeGeneId：明确拒绝非法写法', () => {
    expect(normalizeChrom('Chr1')).toBe('1');
    expect(normalizeChrom('5')).toBe('5');
    expect(() => normalizeChrom('6')).toThrow(InvalidArgumentError);
    expect(normalizeGeneId('at1g01010')).toBe('AT1G01010');
    expect(() => normalizeGeneId('AT1G0101')).toThrow(InvalidArgumentError);
  });
});

describe('onekg_variants', () => {
  it('按区间查：位点、value=1 计数、频率；输出有界且不联网', async () => {
    const dir = syntheticCache();
    const result = await run('onekg_variants', dir, { chrom: '1', start: 100, end: 300 });
    expect(result.raw).toMatchObject({ chrom: '1', start: 100, end: 300, total: 3, n_accessions: 3 });
    expect(result.text).toContain('区间内 3 个');
    expect(result.text).toContain('| 100 | 0 | 0.00% |');
    expect(result.text).toContain('| 300 | 2 | 66.67% |');
    expect(result.text).toContain('local://');
    expect(result.text).toContain('data_state=DATA');
    expect(result.meta.dataState).toBe('DATA');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('按 TAIR10 基因查：基因坐标来自 GFF 索引', async () => {
    const dir = syntheticCache();
    const result = await run('onekg_variants', dir, { gene: 'AT1G01010' });
    expect(result.raw).toMatchObject({ chrom: '1', start: 50, end: 250, total: 2 });
    expect((result.raw as { gene: { id: string } }).gene.id).toBe('AT1G01010');
    expect(result.text).toContain('AT1G01010');
    expect(result.text).toContain('| 200 | 1 | 33.33% |');
  });

  it('空区间：AMBIGUOUS_NO_DATA，并明说“不等于没有变异”', async () => {
    const dir = syntheticCache();
    const result = await run('onekg_variants', dir, { chrom: '1', start: 1000, end: 2000 });
    expect(result.raw).toMatchObject({ total: 0 });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不等于');
  });

  it('未知基因：NO_DATA_CONFIRMED 只表示“不在 TAIR10 表里”', async () => {
    const dir = syntheticCache();
    const result = await run('onekg_variants', dir, { gene: 'AT1G99990' });
    expect(result.meta.dataState).toBe('NO_DATA_CONFIRMED');
    expect(result.text).toContain('不在 Ensembl Plants release 57');
  });

  it('没有 genes.json 时按基因查会明确报缺索引，而不是返回空表', async () => {
    const dir = syntheticCache({ genes: null });
    await expect(run('onekg_variants', dir, { gene: 'AT1G01010' })).rejects.toThrow(/genes\.json|TAIR10 GFF3/);
  });

  it('非法参数在读缓存前拒绝（不发请求、不碰缓存）', async () => {
    const dir = syntheticCache();
    await expect(run('onekg_variants', dir, { chrom: '6', start: 1, end: 10 })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(run('onekg_variants', dir, { chrom: '1', start: 200, end: 100 })).rejects.toThrow(/end 必须/);
    await expect(run('onekg_variants', dir, { chrom: '1', start: 1, end: 10, gene: 'AT1G01010' })).rejects.toThrow(/二选一/);
    await expect(run('onekg_variants', dir, { start: 1, end: 10 })).rejects.toThrow(/chrom/);
    await expect(run('onekg_variants', dir, { chrom: '1', start: 1, end: 10, limit: 201 })).rejects.toThrow(/limit/);
  });

  it('limit 截断后仍 ≤4 KB', async () => {
    const variants = Array.from({ length: 260 }, (_, index) => [100 + index * 10, index % 4] as [number, number]);
    const dir = syntheticCache({ variants });
    const args = { chrom: '1', start: 1, end: 100_000, limit: 200 };
    const variantsTool = tool('onekg_variants', dir);
    const result = await variantsTool.run(args, { ...context(), spillDir: dir });
    expect(result.raw).toMatchObject({ total: 260 });
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
    expect(result.text).toContain('只展示前 30 行');
    const files = readdirSync(path.join(dir, 'onekg')).filter(name => name.endsWith('.tsv'));
    expect(files).toHaveLength(1);
    const saved = path.join(dir, 'onekg', files[0]!);
    expect(result.text).toContain(saved);
    expect(readFileSync(saved, 'utf8').trimEnd().split('\n')).toHaveLength(201);
    const large = await variantsTool.run(args, { ...context(), spillDir: dir, maxBytes: 16384 });
    expect(large.text).not.toContain('完整结果已落盘');
    expect(large.text.split('\n').filter(line => /^\| \d+ \|/.test(line))).toHaveLength(200);
    expect((result.raw as { rows: unknown[] }).rows).toHaveLength(200);
  });
});

describe('onekg_accessions / onekg_accession', () => {
  it('按 admixture group 取集合：精确匹配', async () => {
    const dir = syntheticCache();
    const result = await run('onekg_accessions', dir, { admixture_group: 'Western Europe' });
    expect(result.raw).toMatchObject({ total_matches: 2 });
    expect(result.text).toContain('CYR');
    expect(result.text).toContain('LDV-18');
    expect(result.text).toContain('命中 2 个');
  });

  it('按名称子串 / 测序方筛选；无命中是 NO_DATA_CONFIRMED', async () => {
    const dir = syntheticCache();
    const byName = await run('onekg_accessions', dir, { name: 'ldv' });
    expect(byName.raw).toMatchObject({ total_matches: 1 });
    const bySeq = await run('onekg_accessions', dir, { seq_by: 'monsanto' });
    expect(bySeq.raw).toMatchObject({ total_matches: 3 });
    const none = await run('onekg_accessions', dir, { admixture_group: 'Nowhere' });
    expect(none.meta.dataState).toBe('NO_DATA_CONFIRMED');
    expect(none.text).toContain('不是「该生态型不存在」');
  });

  it('按 ID / 名称取单条元数据', async () => {
    const dir = syntheticCache();
    const byId = await run('onekg_accession', dir, { id: '88' });
    expect(byId.raw).toMatchObject({ id: 88, name: 'CYR' });
    expect(byId.text).toContain('- CS Number：CS76790');
    const byName = await run('onekg_accession', dir, { name: 'bön 1' });
    expect(byName.raw).toMatchObject({ id: 139, name: 'Bön 1' });
    expect(byName.text).toContain('accession 139');
  });

  it('未收录 accession：NO_DATA_CONFIRMED，措辞限定在 1,135 表内', async () => {
    const dir = syntheticCache();
    const result = await run('onekg_accession', dir, { id: '999999' });
    expect(result.meta.dataState).toBe('NO_DATA_CONFIRMED');
    expect(result.text).toContain('不在 1,135 个 accession 表里');
    expect(result.text).toContain('不是「该生态型不存在」');
  });

  it('id 与 name 必须二选一；非法参数在读缓存前拒绝', async () => {
    const dir = syntheticCache();
    await expect(run('onekg_accession', dir, { id: '88', name: 'CYR' })).rejects.toThrow(/二选一/);
    await expect(run('onekg_accession', dir, {})).rejects.toThrow(/二选一/);
    await expect(run('onekg_accession', dir, { id: 'abc' })).rejects.toThrow(/纯数字/);
  });
});
