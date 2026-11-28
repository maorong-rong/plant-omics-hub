import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { invokeTool } from '../src/core/invoke.js';
import { buildMaizegdbIndex } from '../src/sources/maizegdb/index-build.js';
import { manifest } from '../src/sources/maizegdb/manifest.js';
import {
  createMaizegdbTools,
  normalizeGeneId,
  normalizeLocus,
  type MaizegdbToolOptions,
} from '../src/sources/maizegdb/tools.js';

const FIXTURES = 'src/sources/maizegdb/fixtures';

function fixture(name: string): string {
  return readFileSync(path.join(FIXTURES, name), 'utf8');
}

/** 建一个最小下载目录：文件命名与真实缓存一致，内容裁到 4 个 gene / 3 个表达基因。 */
function tempDownloadDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'maizegdb-cache-'));
  const gz = (fixtureName: string, target: string): void => {
    writeFileSync(path.join(dir, target), gzipSync(Buffer.from(fixture(fixtureName), 'utf8')));
  };
  gz('gff-excerpt.gff3', 'Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.gff3.gz');
  gz('nc-excerpt.gff3', 'Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.nc.gff3.gz');
  gz('go-excerpt.csv', 'Zm-B73-REFERENCE-NAM-5.0-GMs-GOTerms.csv.gz');
  gz('locus-v5-excerpt.tsv', 'Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.genemodel_locus.txt.gz');
  gz('locus-v4-excerpt.tsv', 'Zm-B73-REFERENCE-GRAMENE-4.0_Zm00001d.1.genemodel_locus.txt.gz');
  writeFileSync(path.join(dir, 'walley_fpkm.txt'), fixture('walley-fpkm-excerpt.tsv'));
  return dir;
}

async function builtCache(): Promise<string> {
  const dir = tempDownloadDir();
  await buildMaizegdbIndex({ dir, expectedSources: null, requireManifest: false });
  return dir;
}

function tool(name: string, options: MaizegdbToolOptions = {}) {
  const found = createMaizegdbTools(options).find((item) => item.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

function options(cacheRoot: string, expectedSources: MaizegdbToolOptions['expectedSources'] = null): MaizegdbToolOptions {
  return { cacheRoot, expectedSources, now: () => Date.UTC(2026, 10, 24, 2, 0, 0) };
}

describe('MaizeGDB 工具 schema 与 manifest', () => {
  it('三个工具都以 maizegdb_ 开头，parameters 是 object 且禁止额外参数', () => {
    const tools = createMaizegdbTools();
    expect(tools.map((item) => item.name)).toEqual([
      'maizegdb_gene',
      'maizegdb_expression',
      'maizegdb_locus',
    ]);
    for (const item of tools) {
      expect(item.name.startsWith('maizegdb_')).toBe(true);
      expect(item.name.length).toBeLessThanOrEqual(43);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(80);
    }
  });

  it('manifest：T2、官方静态下载面、无鉴权、Cloudflare/许可/FPKM 口径都写清', () => {
    expect(manifest.id).toBe('maizegdb');
    expect(manifest.tier).toBe('T2');
    expect(manifest.apiBase).toBe('https://download.maizegdb.org');
    expect(manifest.auth).toBe('none');
    expect(manifest.species).toEqual(['Zea mays']);
    expect(manifest.services).toEqual(['gene', 'expression']);
    expect(manifest.network).toBe('direct');
    expect(manifest.probe.path).toContain('Zm-B73-REFERENCE-NAM-5.0.README');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('Cloudflare');
    expect(caveats).toContain('未核实');
    expect(caveats).toContain('FPKM');
    expect(caveats).toContain('本地索引');
    expect(caveats).toContain('不是 raw counts');
  });

  it('参数规范化拒绝非法 ID / locus，且不读缓存', () => {
    expect(normalizeGeneId('Zm00001eb000010')).toBe('Zm00001eb000010');
    expect(normalizeGeneId(' Zm00001d000001 ')).toBe('Zm00001d000001');
    expect(() => normalizeGeneId('AT1G01010')).toThrow(InvalidArgumentError);
    expect(() => normalizeGeneId('Zm00001eb1')).toThrow(InvalidArgumentError);
    expect(normalizeLocus('109939982')).toBe('109939982');
    expect(normalizeLocus('zyp1')).toBe('zyp1');
    expect(normalizeLocus('Zm00001eb000010')).toBe('Zm00001eb000010');
    expect(() => normalizeLocus('a b')).toThrow(InvalidArgumentError);
    expect(() => normalizeLocus('')).toThrow(InvalidArgumentError);
    // ID 空间校验：B73 v3 的 GRMZM/AC… 不是 locus 名，直接报空间不符，不落到「本索引没有」。
    expect(() => normalizeLocus('GRMZM2G405699')).toThrow(/v3/);
    expect(() => normalizeLocus('AC233755.2_FG001')).toThrow(/v3/);
    expect(() => normalizeGeneId('zyp1')).toThrow(/maizegdb_locus/);
  });
});

describe('maizegdb_gene（本地索引）', () => {
  it('v5 gene 返回位置、locus、symbol、转录本/外显子/CDS，且输出有界', async () => {
    const cache = await builtCache();
    const result = await invokeTool(tool('maizegdb_gene', options(cache)), { gene_id: 'Zm00001eb000010' }, {});
    expect(result.text).toContain('Zm00001eb000010');
    expect(result.text).toContain('chr1:100-900');
    expect(result.text).toContain('locusA');
    expect(result.text).toContain('LOC100');
    expect(result.text).toContain('GO:0003690');
    expect(result.text).toContain('外显子');
    expect(result.text).toContain('mRNA');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('非编码 GFF 的 gene 也能返回结构', async () => {
    const cache = await builtCache();
    const result = await invokeTool(tool('maizegdb_gene', options(cache)), { gene_id: 'Zm00001eb000030' }, {});
    expect(result.text).toContain('non_coding');
    expect(result.text).toContain('noncoding_transcript');
    expect(result.text).toContain('locusB');
  });

  it('v4 ID 经 locus 映射到唯一 v5 gene；一对多时列候选、不自动挑', async () => {
    const cache = await builtCache();
    const unique = await invokeTool(tool('maizegdb_gene', options(cache)), { gene_id: 'Zm00001d000003' }, {});
    expect(unique.text).toContain('Zm00001eb000030');
    expect(unique.text).toContain('v4 ID');

    const ambiguous = await invokeTool(tool('maizegdb_gene', options(cache)), { gene_id: 'Zm00001d000001' }, {});
    expect(ambiguous.text).toContain('Zm00001eb000010');
    expect(ambiguous.text).toContain('Zm00001eb000020');
    expect(ambiguous.text).toContain('未自动挑一个');
    expect(ambiguous.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('索引里没有该 ID 时是 NO_DATA_CONFIRMED，不是「基因不存在」', async () => {
    const cache = await builtCache();
    const result = await invokeTool(tool('maizegdb_gene', options(cache)), { gene_id: 'Zm00001eb999999' }, {});
    expect(result.text).toContain('没有');
    expect(result.text).toContain('不是「该基因在任何版本/任何物种都不存在」');
    expect(result.meta.dataState).toBe('NO_DATA_CONFIRMED');
  });

  it('非法 gene_id 在读取缓存前拒绝', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'maizegdb-empty-'));
    await expect(invokeTool(tool('maizegdb_gene', options(empty)), { gene_id: 'AT1G01010' }, {}))
      .rejects.toBeInstanceOf(InvalidArgumentError);
  });
});

describe('maizegdb_expression（Walley 2016，本地索引）', () => {
  it('v5 gene 经 locus 映射到唯一 v4 gene，返回组织/条件与 FPKM（fixture 2 个；真实数据集 23 个）', async () => {
    const cache = await builtCache();
    const result = await invokeTool(tool('maizegdb_expression', options(cache)), { gene_id: 'Zm00001eb000030' }, {});
    expect(result.text).toContain('Zm00001d000003');
    expect(result.text).toContain('Walley');
    expect(result.text).toContain('FPKM');
    expect(result.text).toContain('Tissue A=0');
    expect(result.text).toContain('Tissue B=4.000');
    expect(result.text).toContain('不是跨物种结论');
    expect(result.text).not.toContain('正文已按');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('一个 locus 对应多个 v4 基因时列候选、不自动合并/平均', async () => {
    const cache = await builtCache();
    const result = await invokeTool(tool('maizegdb_expression', options(cache)), { gene_id: 'Zm00001eb000010' }, {});
    expect(result.text).toContain('Zm00001d000001');
    expect(result.text).toContain('Zm00001d000002');
    expect(result.text).toContain('未自动合并/平均');
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('v4 ID 直接查表达；tissue 子串过滤生效；过滤未命中不是「不表达」', async () => {
    const cache = await builtCache();
    const direct = await invokeTool(
      tool('maizegdb_expression', options(cache)),
      { gene_id: 'Zm00001d000001', tissue: 'A' },
      {},
    );
    expect(direct.text).toContain('Tissue A=1.500');
    expect(direct.text).toContain('命中 1');

    const miss = await invokeTool(
      tool('maizegdb_expression', options(cache)),
      { gene_id: 'Zm00001d000001', tissue: 'leaf' },
      {},
    );
    expect(miss.text).toContain('可用组织/条件');
    expect(miss.meta.dataState).toBe('NO_DATA_SENTINEL');
    expect(miss.text).toContain('不是该基因在这些组织里表达为 0');
  });
});

describe('maizegdb_locus（本地索引）', () => {
  it('按 locus 名返回多个 v5 gene、symbol、GO 并集和 v4 表达基因', async () => {
    const cache = await builtCache();
    const result = await invokeTool(tool('maizegdb_locus', options(cache)), { locus: 'locusA' }, {});
    expect(result.text).toContain('locusA');
    expect(result.text).toContain('Zm00001eb000010');
    expect(result.text).toContain('Zm00001eb000020');
    expect(result.text).toContain('v4 表达基因');
    expect(result.text).toContain('Zm00001d000001');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('按 v5 gene ID 解析到 locus', async () => {
    const cache = await builtCache();
    const result = await invokeTool(tool('maizegdb_locus', options(cache)), { locus: 'Zm00001eb000030' }, {});
    expect(result.text).toContain('locusB');
    expect(result.text).toContain('Zm00001eb000030');
  });

  it('locus 不存在时是 NO_DATA_CONFIRMED；limit 截断有提示', async () => {
    const cache = await builtCache();
    const missing = await invokeTool(tool('maizegdb_locus', options(cache)), { locus: 'no-such-locus' }, {});
    expect(missing.meta.dataState).toBe('NO_DATA_CONFIRMED');
    expect(missing.text).toContain('不是「该 locus 不存在」');

    const limited = await invokeTool(tool('maizegdb_locus', options(cache)), { locus: 'locusA', limit: 1 }, {});
    expect(limited.text).toContain('只列前 1 / 2 个');
  });
});

describe('缓存与索引', () => {
  it('建索引后 counts / tissues / GO 数正确', async () => {
    const cache = await builtCache();
    const meta = JSON.parse(readFileSync(path.join(cache, 'meta.json'), 'utf8')) as Record<string, unknown>;
    expect(meta.counts).toMatchObject({ genes: 4, structures: 3, loci: 2, expression: 3 });
    expect(meta.tissues).toEqual(['Tissue A', 'Tissue B']);
    expect((meta.expression_study as Record<string, unknown>).measurement).toContain('FPKM');
  });

  it('缓存未就位时明确报错并给 maizegdb:index 命令，不返回空结果', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'maizegdb-empty-'));
    await expect(invokeTool(tool('maizegdb_gene', options(empty)), { gene_id: 'Zm00001eb000010' }, {}))
      .rejects.toThrow(/maizegdb:index/);
    await expect(invokeTool(tool('maizegdb_expression', options(empty)), { gene_id: 'Zm00001eb000010' }, {}))
      .rejects.toThrow(/缓存缺失/);
  });

  it('索引登记的源 sha256 与代码不一致时拒绝读旧缓存', async () => {
    const cache = await builtCache();
    const wrong = { gff: '0'.repeat(64) };
    await expect(invokeTool(tool('maizegdb_locus', options(cache, wrong)), { locus: 'locusA' }, {}))
      .rejects.toThrow(/sha256/);
  });

  it('索引构建拒绝坏 GFF（不在 gene 之前的未知 feature 不静默跳过）', async () => {
    const dir = tempDownloadDir();
    const bad = 'chr1\tNAM\texon\t1\t10\t.\t+\t.\tParent=T1\n';
    writeFileSync(path.join(dir, 'Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.gff3.gz'), gzipSync(Buffer.from(bad)));
    await expect(buildMaizegdbIndex({ dir, expectedSources: null, requireManifest: false }))
      .rejects.toThrow(/在 gene 之前出现/);
  });
});
