import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, ToolDefinition } from '../src/core/types.js';
import { createRegistry } from '../src/sources/index.js';
import { manifest } from '../src/sources/alphafold/manifest.js';
import { validateProbe } from '../src/sources/alphafold/probe.js';
import {
  createAlphaFoldTools,
  MAX_FILE_BYTES,
  normalizeIdentifier,
} from '../src/sources/alphafold/tools.js';

/**
 * 离线回放：数据来自 `src/sources/alphafold/fixtures/`（2026-11-23 本机匿名直连）。
 * 不联网；走真实的 createFetcher（响应读取 + 六态分类），而不是只把 payload 塞给工具。
 */

const cacheDir = mkdtempSync(path.join(tmpdir(), 'alphafold-test-'));
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

const toolList: ToolDefinition[] = createAlphaFoldTools({ cacheRoot: cacheDir });
const byName = new Map(toolList.map((tool) => [tool.name, tool]));

function fixture(file: string): {
  rawBody?: string;
  payload: unknown;
  capture: { status: number; contentType: string; sourceBytes: number; sourceSha256: string };
} {
  const url = new URL(`../src/sources/alphafold/fixtures/${file}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

function textFixture(file: string): string {
  const url = new URL(`../src/sources/alphafold/fixtures/${file}`, import.meta.url);
  return readFileSync(url, 'utf8');
}

function fixtureResponse(file: string, statusOverride?: number): { rawBody: string; status: number; contentType: string } {
  const f = fixture(file);
  return {
    rawBody: f.rawBody ?? JSON.stringify(f.payload),
    status: statusOverride ?? f.capture.status,
    contentType: f.capture.contentType,
  };
}

interface Reply {
  rawBody: string;
  status: number;
  contentType: string;
}

type Overrides = Record<string, Reply | string>;

function routes(overrides: Overrides = {}) {
  const picks = Object.entries(overrides).map(([needle, value]) => [
    needle,
    typeof value === 'string' ? fixtureResponse(value) : value,
  ] as const);
  const table: Array<[string, () => Reply]> = [
    ['/api/prediction/P17839', () => fixtureResponse('prediction-p17839.json')],
    ['/api/prediction/AF-P17839-F1', () => fixtureResponse('prediction-p17839.json')],
    ['/api/prediction/P46290', () => fixtureResponse('prediction-p46290.json')],
    ['/api/prediction/P0ZZZ9', () => fixtureResponse('prediction-notfound.json')],
    ['/files/AF-P17839-F1-confidence_v6.json', () => fixtureResponse('confidence-p17839.json')],
    ['/files/AF-P46290-F1-confidence_v6.json', () => fixtureResponse('confidence-p46290.json')],
    ['/files/AF-P17839-F1-model_v6.pdb', () => ({ rawBody: textFixture('pdb-trim.txt'), status: 200, contentType: 'application/octet-stream' })],
    ['/files/AF-P17839-F1-model_v6.cif', () => ({ rawBody: textFixture('cif-trim.txt'), status: 200, contentType: 'application/octet-stream' })],
  ];
  return (decodedUrl: string): Reply | undefined => {
    for (const [needle, reply] of picks) if (decodedUrl.includes(needle)) return reply;
    for (const [needle, reply] of table) if (decodedUrl.includes(needle)) return reply();
    return undefined;
  };
}

function replay(overrides: Overrides = {}): { http: Fetcher; urls: string[] } {
  const urls: string[] = [];
  const route = routes(overrides);
  const http = createFetcher({ retries: 0 }, async (input) => {
    const decoded = decodeURIComponent(String(input).replace(/\+/g, ' '));
    urls.push(decoded);
    const picked = route(decoded);
    if (!picked) {
      return new Response(`missing fixture for ${decoded}`, { status: 599, headers: { 'content-type': 'text/plain' } });
    }
    return new Response(picked.rawBody, {
      status: picked.status,
      headers: { 'content-type': picked.contentType },
    });
  }) as Fetcher;
  return { http, urls };
}

function tool(name: string): ToolDefinition {
  const found = byName.get(name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

const SEPARATOR = '\n——\n';
function bodyText(textValue: string): string {
  const at = textValue.indexOf(SEPARATOR);
  return at >= 0 ? textValue.slice(0, at) : textValue;
}

describe('AlphaFold 注册、manifest 与 probe', () => {
  it('默认注册表 32 源 117 工具，alphafold 有且只有 3 个工具', () => {
    const registry = createRegistry();
    expect(registry.listSources().map((bundle) => bundle.manifest.id)).toContain('alphafold');
    expect(registry.listSources()).toHaveLength(32);
    expect(registry.listTools()).toHaveLength(117);
    const names = registry.listTools().map((entry) => entry.name).filter((name) => name.startsWith('alphafold_'));
    expect(names.sort()).toEqual(['alphafold_confidence', 'alphafold_file', 'alphafold_model']);
    expect(typeof registry.getSource('alphafold')?.validateProbe).toBe('function');
  });

  it('manifest：T1 有 docs、apiBase 无尾斜杠、许可/版本/边界写明', () => {
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toBe('https://alphafold.ebi.ac.uk/api/openapi.json');
    expect(manifest.apiBase.endsWith('/')).toBe(false);
    expect(manifest.versionNote).toContain('latestVersion');
    const caveats = manifest.caveats?.join('\n') ?? '';
    expect(caveats).toContain('预测结构 ≠ 实验结构');
    expect(caveats).toContain('pLDDT 是置信度');
    expect(caveats).toContain('fragment');
    expect(caveats).toContain('CC BY 4.0');
  });

  it('probe：真实 P17839 记录通过；HTML/空数组/换 accession/缺字段被拒', () => {
    const f = fixture('prediction-p17839.json');
    expect(f.capture.status).toBe(200);
    expect(() => validateProbe(f.payload)).not.toThrow();
    expect(() => validateProbe('<html>')).toThrow();
    expect(() => validateProbe([])).toThrow();
    expect(() => validateProbe([{ ...(f.payload as Array<Record<string, unknown>>)[0], uniprotAccession: 'P46290' }])).toThrow();
    const broke = { ...(f.payload as Array<Record<string, unknown>>)[0] } as Record<string, unknown>;
    delete broke.plddtDocUrl;
    expect(() => validateProbe([broke])).toThrow();
  });
});

describe('标识符与参数校验（本地拒绝，不发请求）', () => {
  it('接受 canonical accession / 模型 ID，统一大写', () => {
    expect(normalizeIdentifier('p17839')).toEqual({ input: 'p17839', accession: 'P17839' });
    expect(normalizeIdentifier(' AF-P17839-F1 ')).toEqual({
      input: 'AF-P17839-F1', accession: 'P17839', modelId: 'AF-P17839-F1', fragment: 'F1',
    });
  });

  it('拒绝基因名、isoform 与非法格式', () => {
    expect(() => normalizeIdentifier('AT1G65480')).toThrow(InvalidArgumentError);
    expect(() => normalizeIdentifier('P46290-2')).toThrow(/isoform/);
    expect(() => normalizeIdentifier('NOTANACC')).toThrow(InvalidArgumentError);
    expect(() => normalizeIdentifier('')).toThrow(InvalidArgumentError);
  });

  it('非法参数不发请求', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['alphafold_model', {}],
      ['alphafold_model', { accession: 'AT1G65480' }],
      ['alphafold_confidence', { accession: 'P17839', window: 5 }],
      ['alphafold_confidence', { accession: 'P17839', start: 20, end: 10 }],
      ['alphafold_file', { accession: 'P17839', format: 'bcif' }],
      ['alphafold_file', { accession: 'P17839', max_bytes: 10 }],
      ['alphafold_file', { accession: 'P17839', extra: 1 }],
    ];
    for (const [name, args] of cases) {
      const { http, urls } = replay();
      const error = await tool(name).run(args, { http }).then(() => null, (e: unknown) => e);
      expect(error, `${name} ${JSON.stringify(args)}`).toBeInstanceOf(InvalidArgumentError);
      expect(urls, `${name} ${JSON.stringify(args)}`).toHaveLength(0);
    }
  });
});

describe('alphafold_model', () => {
  it('P17839：版本/覆盖/平均 pLDDT/文件 URL 齐全，且不写成实验结构', async () => {
    const { http } = replay();
    const result = await tool('alphafold_model').run({ accession: 'P17839' }, { http });
    expect(result.meta.dataState).toBe('DATA');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
    const body = bodyText(result.text);
    for (const needle of [
      'AF-P17839-F1', 'P17839', 'Arabidopsis thaliana', '252 aa', 'v6', '历史 1,2,3,4,5,6', '79.06',
      'AF-P17839-F1-model_v6.pdb', 'AF-P17839-F1-confidence_v6.json',
      '不是 PDB 实验解析结构', 'pLDDT 是模型置信度',
    ]) {
      expect(body, needle).toContain(needle);
    }
    expect(body).not.toContain('MSDKTKGRKEEVVTREY'); // 不把序列正文泼进上下文
    expect(result.text).toContain('data_state=DATA');
    expect(result.text).toContain('bytes=1972');
  });

  it('模型 ID 也能查（AF-P17839-F1 → P17839）', async () => {
    const { http, urls } = replay();
    const result = await tool('alphafold_model').run({ accession: 'AF-P17839-F1' }, { http });
    expect(urls[0]).toContain('/api/prediction/AF-P17839-F1');
    expect(bodyText(result.text)).toContain('P17839');
  });

  it('404 + []：NO_DATA_CONFIRMED，不写成“该蛋白无结构”', async () => {
    const { http } = replay();
    const error = await tool('alphafold_model').run({ accession: 'P0ZZZ9' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(((error as UpstreamError).meta).dataState).toBe('NO_DATA_CONFIRMED');
    expect((error as Error).message).toContain('不等于');
    expect((error as Error).message).toContain('canonical');
  });

  it('多 fragment：逐条列出覆盖区间，并声明不是全长', async () => {
    const f = fixture('prediction-p17839.json');
    const base = (f.payload as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const multi = [
      { ...base, modelEntityId: 'AF-P17839-F1', sequenceStart: 1, sequenceEnd: 252, latestVersion: 6 },
      { ...base, modelEntityId: 'AF-P17839-F2', sequenceStart: 201, sequenceEnd: 452, latestVersion: 6 },
    ];
    const { http } = replay({
      '/api/prediction/P17839': { rawBody: JSON.stringify(multi), status: 200, contentType: 'application/json' },
    });
    const result = await tool('alphafold_model').run({ accession: 'P17839' }, { http });
    const body = bodyText(result.text);
    expect(body).toContain('2 个 fragment');
    expect(body).toContain('F1');
    expect(body).toContain('F2');
    expect(body).toContain('不是全长');
  });
});

describe('alphafold_confidence', () => {
  it('P17839：窗口最低值与连续低置信区段可复现', async () => {
    const { http } = replay();
    const result = await tool('alphafold_confidence').run({ accession: 'P17839', window: 50 }, { http });
    expect(result.meta.dataState).toBe('DATA');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
    const body = bodyText(result.text);
    for (const needle of ['201–250', '43.92', '251–252', '52.72', '1–17', '92–98', '194–252', '模型置信度']) {
      expect(body, needle).toContain(needle);
    }
    expect(body).not.toContain('低置信区段一定错');
  });

  it('start/end 限定子区间；越界在本地拒绝', async () => {
    const { http } = replay();
    const result = await tool('alphafold_confidence').run({ accession: 'P17839', start: 200, end: 252, window: 50 }, { http });
    const body = bodyText(result.text);
    expect(body).toContain('200–252');
    expect(body).not.toContain('1–17');

    const { http: http2, urls } = replay();
    const error = await tool('alphafold_confidence').run({ accession: 'P17839', start: 1, end: 999 }, { http: http2 })
      .then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    // 覆盖范围只有拿到元数据后才知道，因此这里必然已经发过一次元数据请求。
    expect(urls).toHaveLength(1);
  });

  it('单条记录却指定 F2：拒绝；多 fragment 未指定：列出可选 fragment', async () => {
    const { http } = replay();
    const single = await tool('alphafold_confidence').run({ accession: 'P17839', fragment: 'F2' }, { http })
      .then(() => null, (e: unknown) => e);
    expect(single).toBeInstanceOf(InvalidArgumentError);

    const f = fixture('prediction-p17839.json');
    const base = (f.payload as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const multi = [
      { ...base, modelEntityId: 'AF-P17839-F1' },
      { ...base, modelEntityId: 'AF-P17839-F2', sequenceStart: 201, sequenceEnd: 452 },
    ];
    const replayMulti = replay({
      '/api/prediction/P17839': { rawBody: JSON.stringify(multi), status: 200, contentType: 'application/json' },
    });
    const error = await tool('alphafold_confidence').run({ accession: 'P17839' }, { http: replayMulti.http })
      .then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as Error).message).toContain('F1');
    expect((error as Error).message).toContain('F2');
  });
});

describe('alphafold_file', () => {
  it('下载 PDB：落盘 + sha256 + 清单 + 正文不展开结构', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'alphafold-file-'));
    try {
      const local = createAlphaFoldTools({ cacheRoot: root });
      const fileTool = local.find((item) => item.name === 'alphafold_file') as ToolDefinition;
      const { http } = replay();
      const result = await fileTool.run({ accession: 'P17839', format: 'pdb' }, { http });
      const body = bodyText(result.text);
      const pdb = textFixture('pdb-trim.txt');
      const expected = createHash('sha256').update(pdb, 'utf8').digest('hex');
      expect(body).toContain(expected);
      expect(body).toContain('预测模型，不是实验结构');
      expect(body).not.toContain('ATOM ');
      const raw = result.raw as { file: string; bytes: number; sha256: string };
      expect(raw.sha256).toBe(expected);
      expect(raw.bytes).toBe(utf8Bytes(pdb));
      expect(existsSync(raw.file)).toBe(true);
      expect(readFileSync(raw.file, 'utf8')).toBe(pdb);
      const stampPath = (result.raw as { file: string }).file.replace(/-model_v6\.pdb$/, '-model_v6.manifest.json');
      const stamp = JSON.parse(readFileSync(stampPath, 'utf8')) as Record<string, unknown>;
      expect(stamp.license).toContain('CC BY 4.0');
      expect(stamp.bodySha256).toBe(expected);
      expect(stamp.modelVersion).toBe(6);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('缓存命中：第二次不再请求文件 URL，仍复核 sha256', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'alphafold-cache-'));
    try {
      const local = createAlphaFoldTools({ cacheRoot: root });
      const fileTool = local.find((item) => item.name === 'alphafold_file') as ToolDefinition;
      const first = replay();
      await fileTool.run({ accession: 'P17839', format: 'pdb' }, { http: first.http });
      const second = replay();
      const result = await fileTool.run({ accession: 'P17839', format: 'pdb' }, { http: second.http });
      expect(second.urls.every((url) => !url.includes('.pdb'))).toBe(true);
      expect(bodyText(result.text)).toContain('缓存命中');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('超过 max_bytes：拒绝且不落盘', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'alphafold-limit-'));
    try {
      const local = createAlphaFoldTools({ cacheRoot: root });
      const fileTool = local.find((item) => item.name === 'alphafold_file') as ToolDefinition;
      const { http } = replay();
      const error = await fileTool.run({ accession: 'P17839', format: 'pdb', max_bytes: 1024 }, { http })
        .then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as Error).message).toContain('超过上限');
      expect(existsSync(path.join(root, 'P17839'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('文件端点返回 HTML：拒绝落盘', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'alphafold-html-'));
    try {
      const local = createAlphaFoldTools({ cacheRoot: root });
      const fileTool = local.find((item) => item.name === 'alphafold_file') as ToolDefinition;
      const { http } = replay({
        '/files/AF-P17839-F1-model_v6.pdb': { rawBody: '<!doctype html><title>403</title>', status: 200, contentType: 'text/html' },
      });
      const error = await fileTool.run({ accession: 'P17839', format: 'pdb' }, { http })
        .then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as Error).message).toContain('HTML');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('六态与 fixture 证据', () => {
  const state = (file: string, statusOverride?: number) => {
    const f = fixture(file);
    return classifyResponse({
      url: 'https://alphafold.ebi.ac.uk/api/prediction/P17839',
      status: statusOverride ?? f.capture.status,
      body: f.rawBody,
      contentType: f.capture.contentType,
    });
  };

  it('DATA：真实 200 P17839', () => {
    expect(state('prediction-p17839.json').state).toBe('DATA');
  });

  it('NO_DATA_CONFIRMED：404 + 空对象 {}（实测的 not-found 语义）', () => {
    const evidence = state('prediction-notfound.json');
    expect(evidence.state).toBe('NO_DATA_CONFIRMED');
    expect(evidence.sentinel).toContain('空对象');
  });

  it('400 非法格式不被当成 not-found：AMBIGUOUS_NO_DATA', () => {
    expect(state('prediction-bad-format.json').state).toBe('AMBIGUOUS_NO_DATA');
  });

  it('429 / 503 / HTML 403 都不是“无数据”', () => {
    const url = 'https://alphafold.ebi.ac.uk/api/prediction/P17839';
    expect(classifyResponse({ url, status: 429, body: '{"error":"rate limited"}', contentType: 'application/json' }).state)
      .toBe('UPSTREAM_UNREACHABLE');
    expect(classifyResponse({ url, status: 503, body: '{"detail":"busy"}', contentType: 'application/json' }).state)
      .toBe('UPSTREAM_UNREACHABLE');
    expect(classifyResponse({ url, status: 403, body: '<!doctype html><title>403</title>', contentType: 'text/html' }).state)
      .toBe('UPSTREAM_UNREACHABLE');
  });

  it('200 空数组只能 AMBIGUOUS，不降级成 CONFIRMED', () => {
    const evidence = classifyResponse({
      url: 'https://alphafold.ebi.ac.uk/api/prediction/P17839',
      status: 200,
      body: '[]',
      contentType: 'application/json',
    });
    expect(evidence.state).toBe('AMBIGUOUS_NO_DATA');
  });

  it('fixture 原体哈希自洽（回放数据没被改过）', () => {
    for (const file of [
      'prediction-p17839.json', 'prediction-p46290.json', 'prediction-notfound.json',
      'prediction-bad-format.json', 'confidence-p17839.json', 'confidence-p46290.json',
    ]) {
      const f = fixture(file);
      expect(f.rawBody, file).toBeTruthy();
      expect(f.capture.sourceBytes, file).toBe(utf8Bytes(f.rawBody as string));
      expect(f.capture.sourceSha256, file)
        .toBe(createHash('sha256').update(f.rawBody as string, 'utf8').digest('hex'));
      expect(JSON.parse(f.rawBody as string), file).toEqual(f.payload);
    }
  });
});
