import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../src/core/errors.js';
import type { Fetcher } from '../src/core/types.js';
import { homology, sequence } from '../src/sources/ensemblplants/tools.js';

const read = (name: string) => JSON.parse(readFileSync(
  new URL(`../src/sources/ensemblplants/fixtures/${name}`, import.meta.url), 'utf8',
)) as { capture: Record<string, unknown>; payload: any };

function fixed(payload: unknown) {
  const calls: Array<{ url: string; opts: Record<string, unknown> }> = [];
  const http = (async (url: string, opts: Record<string, unknown> = {}) => {
    calls.push({ url, opts });
    return { data: payload, url, status: 200, durationMs: 9, attempts: 1, contentType: 'application/json' };
  }) as Fetcher;
  return { ctx: { http }, calls };
}

/** 两步：第一次 lookup，第二次目标端点。 */
function twoStep(lookup: unknown, target: unknown) {
  const urls: string[] = [];
  const http = (async (url: string) => {
    urls.push(url);
    const isLookup = url.includes('/lookup/');
    return { data: isLookup ? lookup : target, url, status: 200, durationMs: 5,
      attempts: 1, contentType: 'application/json' };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

describe('v0.3.1 补丁：homology 跨物种白名单（水稻→玉米/小麦）', () => {
  const fixture = () => read('homology-oryza-zea-ta.json').payload;

  it('水稻→玉米：type=all 整包中过滤出 1 条 ortholog_one2one', async () => {
    const { ctx, calls } = fixed(fixture());
    const out = await homology.run({ species: 'oryza_sativa', id: 'Os01g0100100', target_species: 'zea_mays' }, ctx);
    expect(calls[0].url).toBe('https://rest.ensembl.org/homology/id/oryza_sativa/Os01g0100100?type=all;content-type=application/json');
    expect(out.structured?.species_counts).toEqual({ zea_mays: 1 });
    expect(out.structured?.filtered).toBe(1);
    expect(out.text).toContain('Zm00001eb127200');
    expect(out.text).toContain('ortholog_one2one');
  });

  it('水稻→小麦：过滤出 3A/3B/3D 三条 ortholog_one2one', async () => {
    const { ctx } = fixed(fixture());
    const out = await homology.run({ species: 'oryza_sativa', id: 'Os01g0100100', target_species: 'triticum_aestivum' }, ctx);
    expect(out.structured?.species_counts).toEqual({ triticum_aestivum: 3 });
    for (const id of ['TraesCS3A02G087000', 'TraesCS3B02G102400', 'TraesCS3D02G087200']) {
      expect(out.text).toContain(id);
    }
  });

  it('多目标逗号分隔：玉米 1 + 小麦 3 同时返回', async () => {
    const { ctx } = fixed(fixture());
    const out = await homology.run({ species: 'oryza_sativa', id: 'Os01g0100100',
      target_species: 'zea_mays, triticum_aestivum' }, ctx);
    expect(out.structured?.species_counts).toEqual({ zea_mays: 1, triticum_aestivum: 3 });
    expect(out.structured?.filtered).toBe(4);
  });

  it('target_species 等于查询物种 → 联网前拒绝，并指向 same_species', async () => {
    const { ctx, calls } = fixed(fixture());
    await expect(homology.run({ species: 'oryza_sativa', id: 'Os01g0100100', target_species: 'oryza_sativa' }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });

  it('白名单外物种 → 联网前拒绝', async () => {
    const { ctx } = fixed(fixture());
    await expect(homology.run({ species: 'oryza_sativa', id: 'Os01g0100100', target_species: 'homo_sapiens' }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
  });
});

describe('v0.3.1 补丁：homology 小麦同种 homoeologues', () => {
  const fixture = () => read('homology-wheat-homoeolog.json').payload;

  it('same_species=true：只保留同种 homoeolog_one2one 2 条（B/D），排除 query 自身与其他物种', async () => {
    const { ctx } = fixed(fixture());
    const out = await homology.run({ species: 'triticum_aestivum', id: 'TraesCS3A02G087000', same_species: true }, ctx);
    const records = out.structured?.records as Array<Record<string, unknown>>;
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.type === 'homoeolog_one2one')).toBe(true);
    expect(records.every((r) => r.target_species === 'triticum_aestivum')).toBe(true);
    expect(records.map((r) => r.target_id)).toEqual(['TraesCS3D02G087200', 'TraesCS3B02G102400']);
    expect(out.text).toContain('同种 homoeolog_one2one 2 条');
    expect(out.text).toContain('type=all 整包本地过滤');
  });

  it('same_species 只支持小麦：水稻请求联网前拒绝', async () => {
    const { ctx, calls } = fixed(fixture());
    await expect(homology.run({ species: 'oryza_sativa', id: 'Os01g0100100', same_species: true }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });

  it('same_species 与 target_species 互斥', async () => {
    const { ctx } = fixed(fixture());
    await expect(homology.run({ species: 'triticum_aestivum', id: 'TraesCS3A02G087000',
      same_species: true, target_species: 'zea_mays' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('same_species 非布尔值 → 拒绝', async () => {
    const { ctx } = fixed(fixture());
    await expect(homology.run({ species: 'triticum_aestivum', id: 'TraesCS3A02G087000', same_species: 'yes' }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
  });
});

describe('v0.3.1 补丁：sequence expand_5prime 正/负链切片', () => {
  const negLookup = () => read('lookup-traescs5a02g391700.json').payload;
  const negSeq = () => read('sequence-genomic-expand-neg.json');
  const posLookup = () => read('lookup-traescs1a02g0000300.json').payload;
  const posSeq = () => read('sequence-genomic-expand-pos.json');

  it('负链 TraesCS5A02G391700：上游取返回序列末尾 seq[-2000:]', async () => {
    const f = negSeq();
    const { ctx, urls } = twoStep(negLookup(), f.payload);
    const out = await sequence.run({ species: 'triticum_aestivum', id: 'TraesCS5A02G391700', expand_5prime: 2000 }, ctx);
    expect(urls[1]).toContain('species=triticum_aestivum');
    expect(urls[1]).toContain('expand_5prime=2000');
    const raw = out.raw as any;
    expect(raw.strand).toBe(-1);
    expect(raw.expand_5prime).toBe(2000);
    expect(raw.gene_length).toBe(11963);
    const record = raw.records[0];
    expect(record.length).toBe(13963);
    expect(record.upstream_length).toBe(2000);
    expect(record.upstream_sequence).toBe(f.payload.seq.slice(-2000));
    expect(record.upstream_sequence).not.toBe(f.payload.seq.slice(0, 2000));
    expect(out.text).toContain('负链取末尾');
    expect(out.text).toContain('5\'上游 2000 bp');
  });

  it('正链 TraesCS1A02G000300：上游取返回序列开头 seq[:2000]', async () => {
    const f = posSeq();
    const { ctx } = twoStep(posLookup(), f.payload);
    const out = await sequence.run({ species: 'triticum_aestivum', id: 'TraesCS1A02G000300', expand_5prime: 2000 }, ctx);
    const raw = out.raw as any;
    expect(raw.strand).toBe(1);
    expect(raw.gene_length).toBe(8998);
    const record = raw.records[0];
    expect(record.length).toBe(10998);
    expect(record.upstream_length).toBe(2000);
    expect(record.upstream_sequence).toBe(f.payload.seq.slice(0, 2000));
    expect(out.text).toContain('正链取开头');
  });

  it('不带 expand_5prime：URL 仍绑定 species，且不生成 upstream', async () => {
    const { ctx, urls } = twoStep(negLookup(), { ...negSeq().payload, seq: 'ACGT'.repeat(10) });
    const out = await sequence.run({ species: 'triticum_aestivum', id: 'TraesCS5A02G391700' }, ctx);
    expect(urls[1]).toContain('/sequence/id/TraesCS5A02G391700?type=genomic;species=triticum_aestivum;content-type=application/json');
    expect(urls[1]).not.toContain('expand_5prime');
    expect((out.raw as any).records[0].upstream_length).toBeUndefined();
  });

  it('expand_5prime 只接受 genomic；protein 与非范围整数在联网前拒绝', async () => {
    const { ctx, calls } = fixed({});
    await expect(sequence.run({ species: 'triticum_aestivum', id: 'TraesCS5A02G391700', type: 'protein', expand_5prime: 2000 }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(sequence.run({ species: 'triticum_aestivum', id: 'TraesCS5A02G391700', expand_5prime: 0 }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(sequence.run({ species: 'triticum_aestivum', id: 'TraesCS5A02G391700', expand_5prime: 10001 }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });
});
