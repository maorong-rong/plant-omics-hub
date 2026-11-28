/**
 * Europe PMC 三个出口：关键词检索 / 单条记录元数据 / 引用与被引。
 *
 * 上游事实（2026-11-23 本机匿名直连，证据见 fixtures/README.md）：
 *   - `/search?query=…&resultType=core&format=json&pageSize=N`：命中数 + 逐条 core 记录
 *     （title / authorString / journalInfo / pubYear / doi / pmid / pmcid / abstractText /
 *      isOpenAccess / license / citedByCount）。
 *   - `/search?query=EXT_ID:<pmid> AND SRC:MED`、`DOI:"…"`、`PMCID:PMC…`：按 ID 取单条。
 *   - `/<source>/<id>/citations` 与 `/<source>/<id>/references`：引用/参考文献列表（hitCount + 条目）。
 *   - 未知 ID / 无命中是 **HTTP 200 + hitCount=0**，不是 404。
 *
 * 口径红线（此前的变更定案，B 档）：
 *   - 只回元数据 + 摘要；不下载、不返回全文，也不声称拿到全文；
 *   - `license` / `isOpenAccess` **逐条原样透传**，不解释成「可用/不可用」；
 *   - 不把逐条 CC BY-NC-SA 之类的许可写成「整库 CC BY」；
 *   - 0 条 / 查无 = AMBIGUOUS_NO_DATA，不写「不存在」。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, truncateToBytes, utf8Bytes } from '../../core/format.js';
import { validateArgs } from '../../core/invoke.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest } from '../../core/request.js';
import { classifyResponse } from '../../core/state.js';
import type { DataState } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const BODY_BUDGET = MAX_BODY_BYTES;
const MAX_LIMIT = 25;
const DEFAULT_LIMIT = 10;
const MAX_QUERY_CHARS = 300;
const LICENSE_JUDGEMENT = '逐条许可，是否可再分发由使用者判断';

// ── 本地校验（全部在联网之前）───────────────────────────────────────────

function assertKnownArgs(args: Obj, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new InvalidArgumentError(`未知参数 ${key}（允许：${allowed.join(' / ')}；尚未联网）`);
    }
  }
}

function requireString(args: Obj, key: string, max = 120): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  if (value.trim().length > max) {
    throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  }
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  }
  return value.trim();
}

function normalizeLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_LIMIT) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${MAX_LIMIT} 的整数（尚未联网）`);
  }
  return raw;
}

/**
 * 识别的 ID 形态：PMID（数字）/ PMCID（PMC…）/ DOI（10.…）。
 *
 * 不做「先猜再改」：给 `PMID:123` 或裸 `123` 都按 PMID；给 `PMC…` 按 PMCID；
 * 给 `10.…` 按 DOI。其它形态直接拒绝，不把任意字符串塞进查询串。
 */
type IdKind = 'pmid' | 'pmcid' | 'doi';

interface DocumentId {
  readonly kind: IdKind;
  readonly value: string;
}

function normalizeDocumentId(args: Obj, key = 'id'): DocumentId {
  const raw = requireString(args, key, 120);
  const text = raw.replace(/^PMID[:：]\s*/i, '').replace(/^PMCID[:：]\s*/i, '').replace(/^DOI[:：]\s*/i, '');
  if (/^PMC\d+$/i.test(text)) return { kind: 'pmcid', value: text.toUpperCase() };
  if (/^\d{1,9}$/.test(text)) return { kind: 'pmid', value: text };
  if (/^10\.\d{4,9}\/\S+$/.test(text)) {
    if (/["\\]/.test(text)) {
      throw new InvalidArgumentError('DOI 含引号或反斜杠，无法安全放进查询串（尚未联网）');
    }
    return { kind: 'doi', value: text };
  }
  throw new InvalidArgumentError(
    '参数 id 只接受 PMID（1–9 位数字）、PMCID（PMC + 数字）或 DOI（10.…；尚未联网）',
  );
}

function documentQuery(id: DocumentId): string {
  if (id.kind === 'pmid') return `EXT_ID:${id.value} AND SRC:MED`;
  if (id.kind === 'pmcid') return `PMCID:${id.value}`;
  return `DOI:"${id.value}"`;
}

function documentLabel(id: DocumentId): string {
  return `${id.kind.toUpperCase()}:${id.value}`;
}

// ── 请求与解析 ──────────────────────────────────────────────────────────

async function getJson(
  ctx: ToolContext,
  url: string,
  options: { timeoutMs?: number; maxTotalMs?: number } = {},
): Promise<{ prepared: ReturnType<typeof prepareRequest>; res: HttpResult }> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    timeoutMs: options.timeoutMs ?? 45_000,
    maxTotalMs: options.maxTotalMs ?? 90_000,
    retries: 1,
  });
  if (res.bodyKind === 'empty' || (res.bodyBytes ?? 1) === 0) {
    throw new UpstreamError(
      `上游 HTTP ${res.status} 但正文为空（0 字节）；同形态也可能由代理/改版产生，不能据此判定数据缺失`,
      {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
        dataState: 'AMBIGUOUS_NO_DATA',
        dataStateEvidence: res.dataStateEvidence as unknown as Record<string, unknown>,
      },
    );
  }
  return { prepared, res };
}

function object(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function optionalString(value: unknown, url: string, what: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') throw new UpstreamShapeError(`${what}不是字符串`, { url });
  const text = value.trim();
  return text === '' ? undefined : text;
}

/** 年份在记录里是字符串、在引用条目里是数字，两者都接受；其它类型仍按结构漂移报错。 */
function optionalYear(value: unknown, url: string, what: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value.trim() === '' ? undefined : value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  throw new UpstreamShapeError(`${what}不是字符串或数字`, { url });
}

function numberField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UpstreamShapeError(`${what}不是有限数字`, { url });
  }
  return value;
}

function optionalNumber(value: unknown, url: string, what: string): number | undefined {
  if (value === null || value === undefined) return undefined;
  return numberField(value, url, what);
}

function stringArray(value: unknown, url: string, what: string): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new UpstreamShapeError(`${what}不是数组`, { url });
  return value.map((item) => {
    if (typeof item !== 'string') throw new UpstreamShapeError(`${what} 的成员不是字符串`, { url });
    return item;
  });
}

function evidenceWith(res: HttpResult, state: DataState, caveat: string): HttpResult {
  const base = res.dataStateEvidence ?? classifyResponse({
    url: res.url,
    status: res.status,
    parsed: res.data,
    ...(res.bodyKind === undefined ? {} : { bodyKind: res.bodyKind }),
    ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
    ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
  });
  return { ...res, dataState: state, dataStateEvidence: { ...base, state, caveat } };
}

// ── 信封 ────────────────────────────────────────────────────────────────

interface SearchEnvelope {
  readonly version: string | undefined;
  readonly hitCount: number;
  readonly results: Obj[];
}

function readSearchEnvelope(data: unknown, url: string): SearchEnvelope {
  const root = object(data, url, 'Europe PMC 检索响应');
  const version = optionalString(root.version, url, 'version');
  const hitCount = numberField(root.hitCount, url, 'hitCount');
  const resultList = object(root.resultList, url, 'resultList');
  if (!Array.isArray(resultList.result)) {
    throw new UpstreamShapeError('resultList.result 不是数组', { url });
  }
  return { version, hitCount, results: resultList.result.map((item) => object(item, url, '检索结果')) };
}

interface CitationEnvelope {
  readonly hitCount: number;
  readonly entries: Obj[];
}

function readCitationEnvelope(data: unknown, url: string): CitationEnvelope {
  const root = object(data, url, 'Europe PMC 引用响应');
  const hitCount = numberField(root.hitCount, url, 'hitCount');
  const list = object(root.citationList, url, 'citationList');
  const raw = list.citation;
  if (raw === undefined || raw === null) return { hitCount, entries: [] };
  if (!Array.isArray(raw)) throw new UpstreamShapeError('citationList.citation 不是数组', { url });
  return { hitCount, entries: raw.map((item) => object(item, url, '引用条目')) };
}

function readReferenceEnvelope(data: unknown, url: string): CitationEnvelope {
  const root = object(data, url, 'Europe PMC 参考文献响应');
  const hitCount = numberField(root.hitCount, url, 'hitCount');
  const list = object(root.referenceList, url, 'referenceList');
  const raw = list.reference;
  if (raw === undefined || raw === null) return { hitCount, entries: [] };
  if (!Array.isArray(raw)) throw new UpstreamShapeError('referenceList.reference 不是数组', { url });
  return { hitCount, entries: raw.map((item) => object(item, url, '参考文献条目')) };
}

// ── 记录字段 ────────────────────────────────────────────────────────────

interface JournalView {
  readonly name?: string;
  readonly volume?: string;
  readonly issue?: string;
  readonly date?: string;
  readonly pages?: string;
}

interface RecordView {
  readonly id?: string;
  readonly source?: string;
  readonly pmid?: string;
  readonly pmcid?: string;
  readonly doi?: string;
  readonly title: string;
  readonly authors?: string;
  readonly journal: JournalView;
  readonly year?: string;
  readonly firstPublicationDate?: string;
  readonly pubTypes: string[];
  readonly language?: string;
  readonly isOpenAccess?: string;
  readonly license?: string;
  readonly citedByCount?: number;
  readonly abstractText?: string;
  readonly mesh: string[];
}

function readRecord(doc: Obj, url: string): RecordView {
  const title = optionalString(doc.title, url, 'title');
  if (title === undefined) throw new UpstreamShapeError('记录缺少 title', { url });

  let journal: JournalView = {};
  const journalInfo = doc.journalInfo;
  if (journalInfo !== undefined && journalInfo !== null) {
    const info = object(journalInfo, url, 'journalInfo');
    const journalObj = info.journal;
    let name: string | undefined;
    if (journalObj !== undefined && journalObj !== null) {
      const journalRecord = object(journalObj, url, 'journalInfo.journal');
      name = optionalString(journalRecord.medlineAbbreviation, url, 'journal.medlineAbbreviation')
        ?? optionalString(journalRecord.title, url, 'journal.title');
    }
    journal = {
      ...(name === undefined ? {} : { name }),
      ...(optionalString(info.volume, url, 'journalInfo.volume') === undefined
        ? {} : { volume: optionalString(info.volume, url, 'journalInfo.volume') }),
      ...(optionalString(info.issue, url, 'journalInfo.issue') === undefined
        ? {} : { issue: optionalString(info.issue, url, 'journalInfo.issue') }),
      ...(optionalString(info.dateOfPublication, url, 'journalInfo.dateOfPublication') === undefined
        ? {} : { date: optionalString(info.dateOfPublication, url, 'journalInfo.dateOfPublication') }),
      ...(optionalString(doc.pageInfo, url, 'pageInfo') === undefined
        ? {} : { pages: optionalString(doc.pageInfo, url, 'pageInfo') }),
    };
  }
  if (journal.name === undefined) {
    const fallback = optionalString(doc.journalTitle, url, 'journalTitle');
    if (fallback !== undefined) journal = { ...journal, name: fallback };
  }

  const pubTypes = stringArray(
    doc.pubTypeList !== undefined && doc.pubTypeList !== null
      ? object(doc.pubTypeList, url, 'pubTypeList').pubType
      : doc.pubType,
    url,
    'pubType',
  );

  const meshRaw = doc.meshHeadingList;
  let mesh: string[] = [];
  if (meshRaw !== undefined && meshRaw !== null) {
    const list = object(meshRaw, url, 'meshHeadingList');
    if (Array.isArray(list.meshHeading)) {
      mesh = list.meshHeading
        .map((item) => (item && typeof item === 'object' && !Array.isArray(item)
          ? optionalString((item as Obj).descriptorName, url, 'meshHeading.descriptorName')
          : undefined))
        .filter((item): item is string => item !== undefined);
    }
  }

  return {
    ...(optionalString(doc.id, url, 'id') === undefined ? {} : { id: optionalString(doc.id, url, 'id') }),
    ...(optionalString(doc.source, url, 'source') === undefined ? {} : { source: optionalString(doc.source, url, 'source') }),
    ...(optionalString(doc.pmid, url, 'pmid') === undefined ? {} : { pmid: optionalString(doc.pmid, url, 'pmid') }),
    ...(optionalString(doc.pmcid, url, 'pmcid') === undefined ? {} : { pmcid: optionalString(doc.pmcid, url, 'pmcid') }),
    ...(optionalString(doc.doi, url, 'doi') === undefined ? {} : { doi: optionalString(doc.doi, url, 'doi') }),
    title,
    ...(optionalString(doc.authorString, url, 'authorString') === undefined
      ? {} : { authors: optionalString(doc.authorString, url, 'authorString') }),
    journal,
    ...(optionalString(doc.pubYear, url, 'pubYear') === undefined ? {} : { year: optionalString(doc.pubYear, url, 'pubYear') }),
    ...(optionalString(doc.firstPublicationDate, url, 'firstPublicationDate') === undefined
      ? {} : { firstPublicationDate: optionalString(doc.firstPublicationDate, url, 'firstPublicationDate') }),
    pubTypes,
    ...(optionalString(doc.language, url, 'language') === undefined
      ? {} : { language: optionalString(doc.language, url, 'language') }),
    ...(optionalString(doc.isOpenAccess, url, 'isOpenAccess') === undefined
      ? {} : { isOpenAccess: optionalString(doc.isOpenAccess, url, 'isOpenAccess') }),
    ...(optionalString(doc.license, url, 'license') === undefined
      ? {} : { license: optionalString(doc.license, url, 'license') }),
    ...(optionalNumber(doc.citedByCount, url, 'citedByCount') === undefined
      ? {} : { citedByCount: optionalNumber(doc.citedByCount, url, 'citedByCount') }),
    ...(optionalString(doc.abstractText, url, 'abstractText') === undefined
      ? {} : { abstractText: optionalString(doc.abstractText, url, 'abstractText') }),
    mesh,
  };
}

function journalLine(journal: JournalView, year: string | undefined): string {
  const name = journal.name ?? '期刊未给';
  const parts = [
    name,
    year ?? '年份未给',
    journal.volume ? `${journal.volume}${journal.issue ? `(${journal.issue})` : ''}` : '',
    journal.pages ?? '',
  ].filter(Boolean);
  return parts.join('｜');
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

/** 表格单元格：压平空白、把 `|` 换掉（否则会切断 markdown 表格），再按字符裁剪。 */
function tableCell(value: string, max: number): string {
  return clip(value.replace(/\s+/g, ' ').replace(/\|/g, '/').trim(), max);
}

/** 裁剪到字节预算：先保表头/前几行，再写“另有 N 行未展示”。 */
function fitBody(header: string, blocks: string[], emptyNote: string): string {
  const footer = (dropped: number) => (dropped > 0 ? `另有 ${dropped} 行本次未展示（正文预算）。` : '');
  let body = header;
  let shown = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const candidate = `${body}\n${blocks[i]}`;
    const suffix = footer(blocks.length - (i + 1));
    if (utf8Bytes(suffix ? `${candidate}\n${suffix}` : candidate) > BODY_BUDGET) break;
    body = candidate;
    shown = i + 1;
  }
  const dropped = blocks.length - shown;
  if (shown === 0) {
    const fallback = utf8Bytes(header) <= BODY_BUDGET ? header : emptyNote;
    return dropped > 0 ? `${fallback}\n${footer(dropped)}` : fallback;
  }
  return dropped > 0 ? `${body}\n${footer(dropped)}` : body;
}

function idSummary(record: RecordView): string {
  return [
    record.pmid ? `PMID ${record.pmid}` : '',
    record.pmcid ? `PMCID ${record.pmcid}` : '',
    record.doi ? `DOI ${record.doi}` : '',
    record.pmid === undefined && record.pmcid === undefined && record.doi === undefined
      ? `上游 ID ${record.id ?? '未给'}` : '',
  ].filter(Boolean).join('｜');
}

function recordExtra(record: RecordView): string {
  return `source: EuropePMC｜license=${record.license ?? '上游未给'}`
    + `｜isOpenAccess=${record.isOpenAccess ?? '上游未给'}｜${LICENSE_JUDGEMENT}｜不取全文`;
}

// ── 工具 1：关键词检索 ──────────────────────────────────────────────────

function searchUrl(q: string, limit: number): string {
  const params = new URLSearchParams();
  params.set('query', q);
  params.set('resultType', 'core');
  params.set('format', 'json');
  params.set('pageSize', String(limit));
  return `${API_BASE}/search?${params.toString()}`;
}

const searchTool: ToolDefinition = {
  name: 'europepmc_search',
  description:
    'Europe PMC 文献检索：按关键词或 Europe PMC 查询语法（如 TITLE:"…"、AUTH:"…"、DOI:"…"）检索生命科学文献，'
    + '返回命中总数与前若干条题录：PMID/PMCID/DOI、标题、期刊/年份、isOpenAccess、逐条 license、被引次数。'
    + '**只做检索与元数据，不取全文、不做事实断言**；license 与 isOpenAccess 原样来自上游，不解释成可用/不可用。'
    + '0 条只说明本次没命中，不等于该文献不存在。',
  parameters: {
    type: 'object',
    properties: {
      q: { type: 'string', description: '关键词或 Europe PMC 查询语法，例如 Triticum aestivum drought / TITLE:"MADS-box"' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT, description: `本次最多返回多少条（1–${MAX_LIMIT}，默认 ${DEFAULT_LIMIT}）` },
    },
    required: ['q'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['q', 'limit']);
    const q = requireString(args, 'q', MAX_QUERY_CHARS);
    const limit = normalizeLimit(args.limit);
    const { prepared, res } = await getJson(ctx, searchUrl(q, limit));
    const envelope = readSearchEnvelope(res.data, prepared.url);

    const header = [
      `Europe PMC 检索：q=${clip(q, 100)}｜命中 ${envelope.hitCount} 条｜本次返回 ${envelope.results.length} 条（resultType=core）`,
      '只回题录与逐条许可，不取全文；license/isOpenAccess 原样来自上游，不解释成可用/不可用。',
    ].join('\n');

    if (envelope.hitCount === 0) {
      const body = [
        `${header}（0 条）`,
        '本次没有命中任何记录；这只说明本次检索为 0，不等于该文献不存在（可能是查询语法、拼写、索引范围或更新时差）。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + hitCount=0：同形态也可能由查询语法/索引更新产生'),
        prepared,
        sourceId: manifest.id,
        raw: { q, hitCount: 0, returned: 0, records: [] },
        extra: `source: EuropePMC｜逐条 license/isOpenAccess 见表；${LICENSE_JUDGEMENT}｜不取全文`,
      });
    }

    const tableHeader = '| PMID/ID | 年 | 期刊 | 标题 | OA | license | 被引 |\n| --- | --- | --- | --- | --- | --- | --- |';
    const rows = envelope.results.map((doc) => {
      const record = readRecord(doc, prepared.url);
      const ident = record.pmid ?? record.pmcid ?? record.id ?? '-';
      return `| ${tableCell(ident, 24)} | ${tableCell(record.year ?? '-', 8)} | ${tableCell(record.journal.name ?? '-', 24)} |`
        + ` ${tableCell(record.title, 52)} | ${tableCell(record.isOpenAccess ?? '-', 4)} |`
        + ` ${tableCell(record.license ?? '上游未给', 24)} | ${record.citedByCount ?? '-'} |`;
    });
    const body = fitBody(header, [tableHeader, ...rows], header);

    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        q,
        version: envelope.version ?? null,
        hitCount: envelope.hitCount,
        returned: envelope.results.length,
        records: envelope.results.map((doc) => {
          const record = readRecord(doc, prepared.url);
          return {
            id: record.id ?? null,
            pmid: record.pmid ?? null,
            pmcid: record.pmcid ?? null,
            doi: record.doi ?? null,
            title: record.title,
            year: record.year ?? null,
            journal: record.journal.name ?? null,
            isOpenAccess: record.isOpenAccess ?? null,
            license: record.license ?? null,
            citedByCount: record.citedByCount ?? null,
          };
        }),
      },
      extra: `source: EuropePMC｜逐条 license/isOpenAccess 见表；${LICENSE_JUDGEMENT}｜不取全文`,
    });
  },
};

// ── 工具 2：单条记录 ────────────────────────────────────────────────────

async function fetchRecord(ctx: ToolContext, id: DocumentId): Promise<{
  prepared: ReturnType<typeof prepareRequest>;
  res: HttpResult;
  record: RecordView | undefined;
  hitCount: number;
}> {
  const params = new URLSearchParams();
  params.set('query', documentQuery(id));
  params.set('resultType', 'core');
  params.set('format', 'json');
  params.set('pageSize', '1');
  const { prepared, res } = await getJson(ctx, `${API_BASE}/search?${params.toString()}`);
  const envelope = readSearchEnvelope(res.data, prepared.url);
  const record = envelope.results.length > 0 ? readRecord(envelope.results[0]!, prepared.url) : undefined;
  return { prepared, res, record, hitCount: envelope.hitCount };
}

const recordTool: ToolDefinition = {
  name: 'europepmc_record',
  description:
    '按 PMID、PMCID 或 DOI 取 Europe PMC 单条文献的元数据与摘要：标题、作者、期刊/卷期页、年份、文献类型、'
    + 'MeSH、被引次数，以及**逐条透传**的 isOpenAccess 与 license。'
    + '**只回题录/摘要，不下载、不返回全文，也不声称拿到全文**；license 原样来自上游，不解释成可用/不可用。'
    + '查无是 200 + hitCount=0，工具写「本次未取到」，不写「该文献不存在」。',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'PMID（如 21186353）、PMCID（如 PMC3326587）或 DOI（如 10.1038/ng.740）' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['id']);
    const id = normalizeDocumentId(args);
    const { prepared, res, record, hitCount } = await fetchRecord(ctx, id);

    if (record === undefined || hitCount === 0) {
      const body = [
        `Europe PMC 记录：查无 ${documentLabel(id)}（上游 hitCount=0）`,
        '本次未取到该 ID 的记录；这不等于该文献不存在（可能是 ID 写法、该库未收录或索引范围不同）。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + hitCount=0：不是有文档的 not-found 哨兵'),
        prepared,
        sourceId: manifest.id,
        raw: { id: documentLabel(id), hitCount, returned: 0 },
        extra: `source: EuropePMC｜license=上游未给｜${LICENSE_JUDGEMENT}｜不取全文`,
      });
    }

    const ids = idSummary(record);
    const mesh = record.mesh.length > 0 ? clip(record.mesh.slice(0, 8).join('；'), 180) : undefined;
    const fixedLines = [
      `Europe PMC 记录：${ids}`,
      `标题：${clip(record.title, 180)}`,
      record.authors ? `作者：${clip(record.authors, 180)}` : '',
      `期刊：${journalLine(record.journal, record.year)}`,
      record.pubTypes.length > 0 ? `类型：${record.pubTypes.join('；')}` : '',
      `来源库：${record.source ?? '未给'}${record.language ? `｜语言：${record.language}` : ''}`
        + `${record.firstPublicationDate ? `｜首次发表：${record.firstPublicationDate}` : ''}`,
      `isOpenAccess：${record.isOpenAccess ?? '上游未给'}｜license：${record.license ?? '上游未给'}`,
      record.citedByCount === undefined ? '' : `被引：${record.citedByCount}（上游 citedByCount）`,
      mesh ? `MeSH：${mesh}` : '',
      '口径：只回题录与摘要；本工具不取全文，不声称拿到全文；许可逐条，是否可再分发由使用者判断。',
    ].filter((line) => line !== '');

    const fixed = fixedLines.join('\n');
    const abstractNote = record.abstractText === undefined
      ? '摘要：上游未给 abstractText（本工具不补造）。'
      : '摘要：';
    const remaining = BODY_BUDGET - utf8Bytes(fixed) - utf8Bytes(`\n${abstractNote}`) - 24;
    const abstractBody = record.abstractText === undefined
      ? ''
      : truncateToBytes(record.abstractText, Math.max(120, remaining)).text;
    const body = record.abstractText === undefined
      ? `${fixed}\n${abstractNote}`
      : `${fixed}\n${abstractNote}${abstractBody}${truncateToBytes(record.abstractText, Math.max(120, remaining)).truncated ? '…' : ''}`;

    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        id: documentLabel(id),
        pmid: record.pmid ?? null,
        pmcid: record.pmcid ?? null,
        doi: record.doi ?? null,
        title: record.title,
        authors: record.authors ?? null,
        journal: record.journal,
        year: record.year ?? null,
        pub_types: record.pubTypes,
        language: record.language ?? null,
        isOpenAccess: record.isOpenAccess ?? null,
        license: record.license ?? null,
        citedByCount: record.citedByCount ?? null,
        mesh: record.mesh,
        has_abstract: record.abstractText !== undefined,
      },
      extra: recordExtra(record),
    });
  },
};

// ── 工具 3：引用 / 参考文献 ──────────────────────────────────────────────

const citeTool: ToolDefinition = {
  name: 'europepmc_cite',
  description:
    '取 Europe PMC 单条文献的引用关系：默认被引（谁引用了它），可选参考文献（它引用了谁）。'
    + '返回上游 citedByCount、引用/参考文献列表命中数，以及前若干条条目（来源库:ID、年、期刊、标题）。'
    + '**这是引用计数/题录，不做引用强度或事实断言**；citedByCount 与 /citations 的 hitCount 可能因更新时刻不同而不等。'
    + '0 条只说明本次没有取到引用记录，不等于该文献没有被引用过。',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'PMID（如 21186353）、PMCID（如 PMC3326587）或 DOI（如 10.1038/ng.740）' },
      direction: {
        type: 'string',
        enum: ['cited_by', 'references'],
        default: 'cited_by',
        description: 'cited_by=被引（谁引用了它，默认）；references=参考文献（它引用了谁）',
      },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT, description: `本次最多返回多少条（1–${MAX_LIMIT}，默认 ${DEFAULT_LIMIT}）` },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['id', 'direction', 'limit']);
    const id = normalizeDocumentId(args);
    const direction = args.direction === undefined ? 'cited_by' : requireString(args, 'direction', 20);
    if (direction !== 'cited_by' && direction !== 'references') {
      throw new InvalidArgumentError('参数 direction 只接受 cited_by / references（尚未联网）');
    }
    const limit = normalizeLimit(args.limit);

    const resolved = await fetchRecord(ctx, id);
    if (resolved.record === undefined || resolved.hitCount === 0) {
      const body = [
        `Europe PMC 引用：查无 ${documentLabel(id)}（上游 hitCount=0）`,
        '本次未取到该 ID 的记录；这不等于该文献不存在（可能是 ID 写法、该库未收录或索引范围不同）。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(resolved.res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + hitCount=0：不是有文档的 not-found 哨兵'),
        prepared: resolved.prepared,
        sourceId: manifest.id,
        raw: { id: documentLabel(id), direction, hitCount: 0, returned: 0 },
        extra: `source: EuropePMC｜license=上游未给｜${LICENSE_JUDGEMENT}｜不取全文`,
      });
    }

    const record = resolved.record;
    const source = record.source;
    const sourceId = record.id;
    if (source === undefined || sourceId === undefined) {
      throw new UpstreamShapeError('记录缺少 source/id，无法拼引用端点', { url: resolved.prepared.url });
    }

    if (direction === 'cited_by' && record.citedByCount === 0) {
      const body = [
        `Europe PMC 引用：${idSummary(record)}`,
        `方向：被引（cited_by）｜上游 citedByCount=0`,
        '上游记录字段为 0，本次未拉取引用明细；0 只表示该字段当前为 0，不等于该文献从未被引用（索引更新有滞后）。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(resolved.res, 'AMBIGUOUS_NO_DATA', 'citedByCount=0：不是有文档的 not-found 哨兵'),
        prepared: resolved.prepared,
        sourceId: manifest.id,
        raw: { id: documentLabel(id), direction, citedByCount: 0, hitCount: 0, returned: 0, entries: [] },
        extra: recordExtra(record),
      });
    }

    const path = direction === 'cited_by' ? 'citations' : 'references';
    const params = new URLSearchParams();
    params.set('format', 'json');
    params.set('pageSize', String(limit));
    const url = `${API_BASE}/${encodeURIComponent(source)}/${encodeURIComponent(sourceId)}/${path}?${params.toString()}`;
    // 引用端点在实测中偶发 30 s 级延迟；给足预算，但不无限重试。
    const { prepared, res } = await getJson(ctx, url, { timeoutMs: 60_000, maxTotalMs: 90_000 });
    const envelope = direction === 'cited_by'
      ? readCitationEnvelope(res.data, prepared.url)
      : readReferenceEnvelope(res.data, prepared.url);

    const directionLabel = direction === 'cited_by' ? '被引（cited_by）' : '参考文献（references）';
    const countLine = direction === 'cited_by'
      ? `上游 citedByCount=${record.citedByCount ?? '未给'}｜引用列表命中 ${envelope.hitCount} 条（本次返回 ${envelope.entries.length} 条）`
      : `参考文献列表命中 ${envelope.hitCount} 条（本次返回 ${envelope.entries.length} 条）`;
    const header = [
      `Europe PMC 引用：${idSummary(record)}`,
      `方向：${directionLabel}｜${countLine}`,
      '只回引用/被引的题录，不做引用强度或事实断言；0 条不等于没有被引用/没有参考文献。',
    ].join('\n');

    if (envelope.entries.length === 0) {
      const body = [
        `${header}（0 条）`,
        '本次没有取到条目；可能是该记录暂无引用/参考文献，也可能是指标更新时差，不能据此写成「不存在」。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + 空列表：同形态也可能由索引更新产生'),
        prepared,
        sourceId: manifest.id,
        raw: {
          id: documentLabel(id), direction, citedByCount: record.citedByCount ?? null,
          hitCount: envelope.hitCount, returned: 0, entries: [],
        },
        extra: recordExtra(record),
      });
    }

    const rows = envelope.entries.map((entry, index) => {
      const entrySource = optionalString(entry.source, prepared.url, '条目 source');
      const entryId = optionalString(entry.id, prepared.url, '条目 id');
      const ref = `${entrySource ?? '?'}:${entryId ?? '?'}`;
      const year = optionalYear(entry.pubYear, prepared.url, '条目 pubYear') ?? '-';
      const journal = optionalString(entry.journalAbbreviation, prepared.url, '条目 journalAbbreviation') ?? '-';
      const title = optionalString(entry.title, prepared.url, '条目 title') ?? '（上游未给标题）';
      return direction === 'cited_by'
        ? `| ${tableCell(ref, 28)} | ${tableCell(year, 8)} | ${tableCell(journal, 20)} | ${tableCell(title, 48)} |`
        : `| ${index + 1} | ${tableCell(ref, 28)} | ${tableCell(year, 8)} | ${tableCell(journal, 20)} | ${tableCell(title, 48)} |`;
    });
    const tableHeader = direction === 'cited_by'
      ? '| 来源:ID | 年 | 期刊 | 标题 |\n| --- | --- | --- | --- |'
      : '| # | 来源:ID | 年 | 期刊 | 标题 |\n| --- | --- | --- | --- | --- |';
    const body = fitBody(header, [tableHeader, ...rows], header);

    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        id: documentLabel(id),
        direction,
        citedByCount: record.citedByCount ?? null,
        hitCount: envelope.hitCount,
        returned: envelope.entries.length,
        entries: envelope.entries.map((entry) => ({
          source: entry.source ?? null,
          id: entry.id ?? null,
          year: entry.pubYear ?? null,
          journal: entry.journalAbbreviation ?? null,
          title: entry.title ?? null,
        })),
      },
      extra: recordExtra(record),
    });
  },
};

/** 统一做参数校验：未知参数/缺必填在任何请求之前拒绝。 */
const checked = (def: ToolDefinition): ToolDefinition => {
  const run = def.run;
  def.run = async (args, ctx) => {
    validateArgs(def, args);
    return run(args, ctx);
  };
  return def;
};

export const tools: ToolDefinition[] = [checked(searchTool), checked(recordTool), checked(citeTool)];
