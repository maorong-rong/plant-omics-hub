/**
 * 检索层的**本地重排 + top-3 选型卡**（2026-11-26，零 LLM、零网络）。
 *
 * 背景：候选生成修好后，`hub_find_sources` 能把正确工具送进候选池，但"选哪个"仍丢给
 * 模型在几十个工具里挑。本模块把这一步变成检索层的输出：
 *   1. 在**已产出的候选集**里按「意图-工具签名」重排（不新增候选、不改工具实现）；
 *   2. 输出一张 top-3 卡（工具 + 一句为什么 + 何时该用别的）；
 *   3. 同源/跨源重叠对给出成对消歧文案（19 对 P0，见 `disambiguation.ts`）；
 *   4. 跨源题至少让 top-3 覆盖 2 个源（桥接边离线 build，见 `bridgeBetween`）。
 *
 * 约束（与 issue 的边界一致）：
 *   - 不按题号分支、不按题目文本白名单；
 *   - 所有信号都来自能力目录（intents / speciesScope / step 契约）与**问句形态**
 *     （编号命名空间、检索/列表动词、步骤连接词），能推广到没见过的问法；
 *   - 排序是纯函数：同输入同输出，单测可直接钉住。
 */

import {
  INTENT_BY_ID,
  TOOL_CAPABILITIES,
  type IntentId,
} from './capability-catalog.js';
import {
  producesSatisfies,
  STEP_CONTRACTS,
  type EntityKind,
  type StepRole,
} from './step-contracts.js';
import { DISAMBIGUATION_PAIRS, type DisambiguationPair } from './disambiguation.js';

/** 重排需要的最小候选视图（由 find-sources 的 Scored 投影而来）。 */
export interface RankableCandidate {
  readonly tool: string;
  readonly sourceId: string;
  readonly intents: readonly IntentId[];
  readonly role: StepRole;
  readonly consumes: readonly EntityKind[];
  readonly produces: readonly EntityKind[];
  /** 注册顺序：仅作稳定的最后一级平局键。 */
  readonly order: number;
}

/** 重排用的问句/识别视图；不直接依赖 find-sources 的内部类型，避免循环依赖。 */
export interface SelectionContext {
  readonly question: string;
  readonly normalized: string;
  readonly explicitIntents: readonly IntentId[];
  readonly intents: readonly IntentId[];
  readonly species: readonly string[];
  readonly namedSources: readonly string[];
  readonly identifierKeyed: boolean;
  /** 分句视图；单分句为空数组。 */
  readonly clauses: ReadonlyArray<{
    readonly text: string;
    readonly intents: readonly IntentId[];
    readonly species: readonly string[];
    readonly namedSources: readonly string[];
  }>;
}

/** 选中工具卡：结构化字段 + 一句为什么 + 何时用别的。 */
export interface SelectionCard {
  readonly tool: string;
  readonly sourceId: string;
  /** 为什么先选它（可核对：点名源/显式意图/编号形状/链上位置）。 */
  readonly why: string;
  /** 什么时候该改用它后面的那个工具（区分信息，不是重复描述）。 */
  readonly whenOther?: string;
  /** 同源/跨源重叠对的成对消歧；只在配对数进候选时出现。 */
  readonly disambiguation?: ReadonlyArray<{
    readonly withTool: string;
    readonly useThis: string;
    readonly useOther: string;
  }>;
}

export interface SelectionRanking {
  /** 全局有序的工具名（不分组）；消费方按需取前 N。 */
  readonly ranked: readonly string[];
  /** 给模型的默认候选（≤5）：在 ranked 基础上保证链的每一步至少有一条。 */
  readonly tools: readonly string[];
  readonly cards: readonly SelectionCard[];
  /** 是否跨源题（候选覆盖 ≥2 源，且问句有链式/多分句线索）。 */
  readonly crossSource: boolean;
}

/** 意图 → 问句要的返回形状（只登记有实体语义的；其它意图不参与形状加分）。 */
const INTENT_OUTPUT: Readonly<Partial<Record<IntentId, readonly EntityKind[]>>> = {
  expression: ['expression-matrix'],
  singlecell: ['dataset-id', 'expression-matrix'],
  variant: ['variant-set'],
  'id-convert': ['gene-id'],
  sample: ['project-id', 'dataset-id'],
  orthogroup: ['gene-record'],
  sequence: ['gene-record'],
  annotation: ['gene-record'],
};

/** 弱意图：只说明"有哪些/目录"，不构成具体返回形状。 */
const WEAK: ReadonlySet<IntentId> = new Set<IntentId>(['catalog']);

/** 问句里出现的输入形状（编号/坐标/文档号/项目号…）。 */
export function inferInputKinds(ctx: SelectionContext): Set<EntityKind> {
  const text = ctx.normalized;
  const kinds = new Set<EntityKind>();
  const has = (re: RegExp): boolean => re.test(text);
  /**
   * 只认**真的给了基因编号**的问法（编号形态 / "某个基因"这种特指），不认裸 `基因`：
   * 「搜抗病基因」给的是关键词，不是一条 gene-id；把裸词当输入形状会让 resolve 类工具
   * 压过 search 类工具（D054 的"搜抗病→查详情"链第一步被 string_resolve 抢走）。
   * `identifierKeyed` 也不够：`有哪些 accession` 是把 accession 当**返回物**，
   * 不是在提供编号（onekg 集合题因此被单条工具抢了首位）。
   */
  if (has(/traes|at[1-5]g|loc_os|os\d{2}g|zm00001|fveschr|locus|gene\s*id|基因\s*id/)) kinds.add('gene-id');
  /**
   * 蛋白编号只认**真的给了 UniProt accession / 明说编号**的问法。
   * 旧实现把裸 `uniprot` 也当输入形状：`最后用该蛋白在 UniProt 找条目`（D057）
   * 只是点名了目标源，并没有给 accession，却让 `uniprot_get_entry`（按 accession 精确取）
   * 拿到形状加分并压过 `uniprot_search_proteins`（按名检索）。点名源 ≠ 提供了该源的输入。
   */
  if (has(/(?:^|[^a-z0-9])(?:[opq][0-9][a-z0-9]{3}[0-9]|[a-nr-z][0-9](?:[a-z][a-z0-9]{2}[0-9]){1,2})(?:$|[^a-z0-9])/)) kinds.add('protein-id');
  if (has(/uniprot\s*(?:accession|编号|记录号|id)|swiss-prot\s*(?:accession|编号)|蛋白\s*id|protein\s*id/)) kinds.add('protein-id');
  if (has(/文档\s*id|doc\s*id|pmid|doi|文献号/)) kinds.add('doc-id');
  if (has(/项目|project|表达谱/)) kinds.add('project-id');
  if (has(/数据集|dataset/)) kinds.add('dataset-id');
  if (has(/pfam|pf\d{5}/)) kinds.add('pfam-id');
  if (has(/染色体位置|位置|坐标|区间|coords|snp/)) kinds.add('coords');
  if (has(/locus/)) kinds.add('locus');
  if (has(/变异位点|snp|variant/)) kinds.add('variant-set');
  return kinds;
}

/** 问句里被点名的编号命名空间（用于形状加分，不等同于"点名源"）。 */
function namespaceHits(text: string): Set<string> {
  const hits = new Set<string>();
  if (/pf\d{5}/.test(text)) hits.add('interpro');
  if (/go:\d{7}/.test(text)) hits.add('quickgo');
  if (/ma\d{4}\.\d/.test(text)) hits.add('jaspar');
  if (/pwy-[a-z0-9]+/.test(text)) hits.add('plantcyc');
  if (/r-[a-z]{3}-\d+/.test(text)) hits.add('plantreactome');
  if (/e-mtab-\d+/.test(text)) hits.add('gxa');
  if (/af-[a-z0-9]+-f\d+/.test(text)) hits.add('alphafold');
  return hits;
}

/** 候选落在哪一步（1-based）。单分句题恒为 1。 */
export function assignStep(
  candidate: RankableCandidate,
  ctx: SelectionContext,
): number {
  if (ctx.clauses.length <= 1) return 1;
  /**
   * 点名源优先落在**点它的那个分句**：`拟南芥/水稻/玉米/小麦在 PlantCyc 里对应哪个 database id`
   * 的目录工具只登记了 catalog，按意图会落到第二分句（下载/目录），于是被当成"后一步"
   * 扣分——而用户点名 PlantCyc 问的正是第一分句。只有该分句没有意图匹配时才用这条，
   * 强意图匹配仍优先（`GXA 实验 E-MTAB… 的表达矩阵`要落在表达那一步）。
   */
  const namedClause = ctx.clauses.findIndex((clause) =>
    clause.namedSources.length > 0 && clause.namedSources.includes(candidate.sourceId));
  const matching = ctx.clauses
    .map((clause, index) => ({ clause, index }))
    .filter(({ clause }) =>
      clause.intents.length > 0 && clause.intents.some((id) => candidate.intents.includes(id)));
  const strongMatch = matching.some(({ clause }) =>
    clause.intents.some((id) => candidate.intents.includes(id) && id !== 'catalog'));
  if (!strongMatch && namedClause >= 0) return namedClause + 1;
  if (matching.length > 0) {
    /**
     * 发现/解析/转换类放**前**一步，取数/汇总类放**后**一步；与 plan.ts 同一取舍
     * （依赖边优先于用户写反的顺序）。同一意图在两个分句都出现时靠它分流。
     */
    const forward = candidate.role === 'discover' || candidate.role === 'resolve' || candidate.role === 'convert';
    return (forward ? matching[0]! : matching[matching.length - 1]!).index + 1;
  }
  const bySource = ctx.clauses.findIndex((clause) =>
    clause.namedSources.length > 0 && clause.namedSources.includes(candidate.sourceId));
  return bySource >= 0 ? bySource + 1 : 1;
}

/**
 * 桥接表：源 A 的某个工具产出实体 E，源 B 的某个工具消费 E，则 A → B 存在一条桥。
 *
 * **离线 build**（模块加载时从能力目录 + step 契约算一次，零网络、零 LLM）。
 * 它不是"必须按此顺序调用"的硬编码：只回答"这两步能不能接上、靠什么实体接上"，
 * 用于跨源题的排序与验收（top-3 至少覆盖 2 个源）。
 */
const BRIDGES: ReadonlyMap<string, ReadonlyMap<string, readonly EntityKind[]>> = (() => {
  const producers = new Map<string, Set<EntityKind>>();
  const consumers = new Map<string, Set<EntityKind>>();
  for (const capability of TOOL_CAPABILITIES) {
    const contract = STEP_CONTRACTS[capability.tool];
    if (!contract) continue;
    for (const kind of contract.produces ?? []) {
      const set = producers.get(capability.sourceId) ?? new Set<EntityKind>();
      set.add(kind);
      producers.set(capability.sourceId, set);
    }
    for (const kind of contract.consumes ?? []) {
      const set = consumers.get(capability.sourceId) ?? new Set<EntityKind>();
      set.add(kind);
      consumers.set(capability.sourceId, set);
    }
  }
  const table = new Map<string, Map<string, EntityKind[]>>();
  for (const [from, produced] of producers) {
    for (const [to, consumed] of consumers) {
      if (from === to) continue;
      const shared = [...produced].filter((kind) =>
        [...consumed].some((want) => producesSatisfies(kind, want)));
      if (shared.length === 0) continue;
      const inner = table.get(from) ?? new Map<string, EntityKind[]>();
      inner.set(to, shared);
      table.set(from, inner);
    }
  }
  return table;
})();

/** A → B 的桥接实体；无桥返回 undefined。 */
export function bridgeBetween(from: string, to: string): readonly EntityKind[] | undefined {
  return BRIDGES.get(from)?.get(to);
}

/** 一段文字里出现的"想要的返回物"（只看与实体目录同名的名词）。 */
function clauseOutputKinds(text: string): Set<EntityKind> {
  const normalized = text.toLowerCase();
  const kinds = new Set<EntityKind>();
  if (/project\s*id|项目\s*id|表达谱项目/.test(normalized)) kinds.add('project-id');
  if (/dataset|数据集/.test(normalized)) kinds.add('dataset-id');
  if (/文档\s*id|doi|pmid/.test(normalized)) kinds.add('doc-id');
  if (/组装|装配|assembly/.test(normalized)) kinds.add('assembly-id');
  if (/基因\s*id|gene\s*id|locus/.test(normalized)) kinds.add('gene-id');
  if (/pfam|pf\d{5}/.test(normalized)) kinds.add('pfam-id');
  if (/uniprot|蛋白\s*id|protein/.test(normalized)) kinds.add('protein-id');
  if (/位置|坐标|区间|coords/.test(normalized)) kinds.add('coords');
  if (/表达量|表达矩阵|fpkm|tpm|matrix/.test(normalized)) kinds.add('expression-matrix');
  if (/变异位点|snp|variant/.test(normalized)) kinds.add('variant-set');
  return kinds;
}

/**
 * 形状加分：输入形状 / 本步要的返回物 / 链上衔接。
 *
 * 链上衔接用**候选自己的 step 契约**（produces → consumes），不是按意图猜：
 * `表达谱项目`这一步产出 project-id，下一步的 expression_query 消费 project-id，
 * 两者才是真能接上的链。
 */
function shapeScore(
  candidate: RankableCandidate,
  ctx: SelectionContext,
  step: number,
  inputKinds: ReadonlySet<EntityKind>,
  byStep: ReadonlyMap<number, readonly RankableCandidate[]>,
): number {
  let score = 0;
  const inputHits = candidate.consumes.filter((kind) => inputKinds.has(kind)).length;
  score += Math.min(2, inputHits) * 2.5;

  const outputs = new Set<EntityKind>();
  for (const id of ctx.explicitIntents.length > 0 ? ctx.explicitIntents : ctx.intents) {
    for (const kind of INTENT_OUTPUT[id] ?? []) outputs.add(kind);
  }
  score += candidate.produces.filter((kind) => outputs.has(kind)).length * 0.6;

  // 「这一步自己说要什么」：本分句文本里点名的返回物与工具 produces 对上。
  const own = step <= ctx.clauses.length ? clauseOutputKinds(ctx.clauses[step - 1]!.text) : new Set<EntityKind>();
  if (candidate.produces.some((kind) => own.has(kind))) score += 1.2;

  if (ctx.clauses.length > 1) {
    const later = (byStep.get(step + 1) ?? []).flatMap((next) => next.consumes);
    const earlier = (byStep.get(step - 1) ?? []).flatMap((prev) => prev.produces);
    if (candidate.produces.some((kind) => later.some((want) => producesSatisfies(kind, want)))) score += 1.2;
    if (candidate.consumes.some((kind) => earlier.some((give) => producesSatisfies(give, kind)))) score += 0.8;
  }
  return score;
}

/** 意图贴合度（与 find-sources 的 matchSpecificity 同口径，但不依赖其内部函数）。 */
function intentFit(tool: RankableCandidate, intents: readonly IntentId[]): number {
  if (tool.intents.length === 0) return 0;
  let hit = 0;
  for (const id of intents) if (tool.intents.includes(id)) hit += WEAK.has(id) ? 0.25 : 1;
  return hit / tool.intents.length;
}

function explicitFit(tool: RankableCandidate, intents: readonly IntentId[]): number {
  return intentFit(tool, intents);
}

function hitCount(tool: RankableCandidate, intents: readonly IntentId[]): number {
  return intents.filter((id) => !WEAK.has(id) && tool.intents.includes(id)).length;
}

/**
 * 重排 + top-3 卡。入参是**已召回候选**，本函数不增删候选。
 *
 * 排序键（从主到次）：
 *   1. 多步题：步骤顺序（用户写的分句顺序，发现/解析在前）；
 *   2. `fit`：点名源 × 意图贴合 × 编号/参数形状 × 链上位置；
 *   3. 语义等级（承诺 > 实测 > 示例非承诺）由上游候选顺序体现，这里只保持稳定；
 *   4. 注册顺序。
 */
export function rankSelection(
  candidates: readonly RankableCandidate[],
  ctx: SelectionContext,
): SelectionRanking {
  const inputKinds = inferInputKinds(ctx);
  /** 问题是否真的**给了**一个精确编号（不是"有哪些 accession"这种问返回物的写法）。 */
  const hasExactIdentifier = /traes|at[1-5]g|loc_os|os\d{2}g|zm00001|fveschr|pf\d{5}|go:\d{7}|pwy-|r-[a-z]{3}-\d+|e-mtab-|af-[a-z0-9]+-f\d+|rid\s*[:：]?\s*[a-z0-9]{8,}|(?:^|[^a-z0-9])(?:[opq][0-9][a-z0-9]{3}[0-9])/.test(ctx.normalized);
  const namespaces = namespaceHits(ctx.normalized);
  const named = new Set(ctx.namedSources);
  const multiStep = ctx.clauses.length > 1;
  /**
   * 点名源**第一次出现的分句**（1 起）。多步题里「点名」要按步骤结算：
   * D057 最后一句才说「在 UniProt 找条目」，UniProt 却被当成全题的点名源 +10，
   * 把只能按 accession 精确取的 `uniprot_get_entry` 顶到第一步，真正该先跑的
   * ensemblplants lookup 被压到第 6 位。规则：源名只在**它出现的那一步及之后**加分，
   * 不回溯到前面的步骤；单步题不受影响（全部都是第 1 步）。
   */
  const namedStepOf = new Map<string, number>();
  ctx.clauses.forEach((clause, index) => {
    for (const source of clause.namedSources) {
      if (!namedStepOf.has(source)) namedStepOf.set(source, index + 1);
    }
  });

  const stepOf = new Map(candidates.map((candidate) => [candidate.tool, assignStep(candidate, ctx)]));
  const byStep = new Map<number, RankableCandidate[]>();
  for (const candidate of candidates) {
    const step = stepOf.get(candidate.tool) ?? 1;
    const list = byStep.get(step) ?? [];
    list.push(candidate);
    byStep.set(step, list);
  }
  const scored = candidates.map((candidate) => {
    const step = stepOf.get(candidate.tool) ?? 1;
    let fit = 0;
    const namedHere = !multiStep || step >= (namedStepOf.get(candidate.sourceId) ?? 1);
    if (namedHere && named.has(candidate.sourceId)) fit += 10.0;
    fit += explicitFit(candidate, ctx.explicitIntents) * 2.0;
    fit += intentFit(candidate, ctx.intents) * 1.0;
    fit += hitCount(candidate, ctx.intents) * 0.35;
    fit += shapeScore(candidate, ctx, step, inputKinds, byStep);
    if (namespaces.has(candidate.sourceId)) fit += 0.8;
    /**
     * 有精确编号时，取记录的 fetch/resolve 优先于"按关键词发现目录"的 discover：
     * 用户已经给了 AT2G37640/TraesCS…，要的是这条记录，不是再检索一遍目录。
     * 这是形状信号的延伸，不按工具名；没有编号时 discover 不吃惩罚。
     */
    if (hasExactIdentifier && candidate.role === 'discover') fit -= 1.0;
    /**
     * 步骤位置是**加分/减分**项，不是主排序键：候选生成的原顺序已经携带很多正确信号，
     * 用步骤做字典序会把它整体推翻（实测 conversion 层 R@5 从 98% 掉到 84%）。
     * 每往后一步扣 1.0，既保证链的先后，又不至于让"后一步的强匹配"永远排不上来。
     */
    if (multiStep) fit -= (step - 1) * 1.0;
    // 登记越宽、命中的具体意图越少，优先级越低（沿用候选生成的同一取舍）。
    if (candidate.intents.length > 2) {
      fit -= (candidate.intents.length - 2) * 0.08 * (1 - explicitFit(candidate, ctx.explicitIntents));
    }
    return { candidate, step, fit };
  });

  const ordered = [...scored].sort((a, b) =>
    b.fit - a.fit
    || a.candidate.order - b.candidate.order);

  const rankedRaw = ordered.map((item) => item.candidate.tool);
  const sourceSpan = new Set(candidates.map((candidate) => candidate.sourceId));
  const chainCue = multiStep || ctx.question.split(/[，。；;！？!?]/).length > 1;
  const crossSource = sourceSpan.size >= 2 && chainCue && hasBridge(sourceSpan);
  /**
   * 跨源题：top-3 至少覆盖 2 个源（issue 的显式要求）。
   * 只调整**顺序**，不增删候选；被换位的那条仍在 ranked 里。
   */
  const sourceOf = new Map(candidates.map((candidate) => [candidate.tool, candidate.sourceId]));
  const ranked = crossSource ? ensureCrossSource(rankedRaw, sourceOf) : rankedRaw;
  const cards = buildCards(ordered, ctx, ranked);
  const tools = coverSteps(ranked, stepOf, 5);
  return { ranked, tools, cards, crossSource };
}

/**
 * 保证链的每一步在前 `limit` 个里至少有一条。
 *
 * 「先找项目，再查表达」如果 5 个名额全被表达类工具占满，模型第一步就无路可走；
 * 旧实现用"按步骤轮转"解决，本地重排改成"按链路顺序 + 形状"后仍需要这道保险。
 * 只换位，不增删候选。
 */
function coverSteps(
  ranked: readonly string[],
  stepOf: ReadonlyMap<string, number>,
  limit: number,
): string[] {
  const out = ranked.slice(0, limit);
  const maxStep = Math.max(0, ...ranked.map((tool) => stepOf.get(tool) ?? 1));
  for (let step = 1; step <= maxStep; step += 1) {
    if (out.some((tool) => (stepOf.get(tool) ?? 1) === step)) continue;
    const replacement = ranked.find((tool) => (stepOf.get(tool) ?? 1) === step && !out.includes(tool));
    if (replacement === undefined || out.length === 0) continue;
    out[out.length - 1] = replacement;
  }
  return out;
}

/** 候选覆盖的源之间是否真有桥接边（离线表；避免把"恰好两个源"都说成跨源链）。 */
function hasBridge(sources: ReadonlySet<string>): boolean {
  const list = [...sources];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = 0; j < list.length; j += 1) {
      if (i !== j && bridgeBetween(list[i]!, list[j]!) !== undefined) return true;
    }
  }
  return false;
}

/** 让跨源题的 top-3 至少覆盖 2 个源；不改 ranked 顺序，只重排/补位。 */
function ensureCrossSource(
  ranked: string[],
  sourceOf: ReadonlyMap<string, string>,
  limit = 3,
): string[] {
  if (ranked.length <= 1) return ranked;
  const head = ranked.slice(0, limit);
  const sources = new Set(head.map((tool) => sourceOf.get(tool)));
  if (sources.size >= 2) return ranked;
  // 找第一个不同源的候选，与第 limit 位交换（保持其余顺序）。
  const foreign = ranked.slice(limit).find((tool) => !sources.has(sourceOf.get(tool)));
  if (!foreign) return ranked;
  const next = [...ranked];
  const cut = Math.min(limit, next.length) - 1;
  const at = next.indexOf(foreign);
  const displaced = next[cut]!;
  next[cut] = foreign;
  next[at] = displaced;
  return next;
}

function buildCards(
  ordered: ReadonlyArray<{ candidate: RankableCandidate; step: number; fit: number }>,
  ctx: SelectionContext,
  ranked: readonly string[],
): SelectionCard[] {
  const byTool = new Map(ordered.map((item) => [item.candidate.tool, item]));
  /**
   * 多步题的 top-3 要**覆盖步骤**，不能全是第一步的候选：
   * `先解析 symbol，再取 GeneRIF` 的卡如果 3 条都在第一步，模型看不到第二步该调什么。
   * 只在"一条第二步候选都没有"时补位，不整体按步骤重排（整体重排实测把
   * conversion/cross 的 R@3 拉低 10+ 个百分点，因为步骤归属本身是启发式）。
   */
  let display = [...ranked];
  if (ctx.clauses.length > 1) {
    const step2 = ordered.find((item) => item.step > 1 && display.includes(item.candidate.tool));
    const head = display.slice(0, 3);
    if (step2 && !ordered.some((item) => item.step > 1 && head.includes(item.candidate.tool))) {
      const at = display.indexOf(step2.candidate.tool);
      const displaced = display[2]!;
      display[2] = step2.candidate.tool;
      display[at] = displaced;
    }
  }
  const top = display.slice(0, 3);  const cards: SelectionCard[] = top.map((tool, index) => {
    const item = byTool.get(tool)!;
    const candidate = item.candidate;
    const matched = (ctx.explicitIntents.length > 0 ? ctx.explicitIntents : ctx.intents)
      .filter((id) => !WEAK.has(id) && candidate.intents.includes(id));
    const reasons: string[] = [];
    if (ctx.namedSources.includes(candidate.sourceId)) reasons.push(`点名源 ${candidate.sourceId}`);
    if (matched.length > 0) {
      reasons.push(`命中意图 ${matched.map((id) => INTENT_BY_ID.get(id)?.label ?? id).join('、')}`);
    }
    if (item.step > 1) reasons.push(`链上第 ${item.step} 步`);
    if (candidate.consumes.some((kind) => inferInputKinds(ctx).has(kind))) {
      reasons.push(`输入形状匹配（${candidate.consumes.filter((kind) => inferInputKinds(ctx).has(kind)).join('/')}）`);
    }
    if (reasons.length === 0) reasons.push(`返回形状匹配（${candidate.produces.join('/') || candidate.role}）`);
    const why = reasons.join('；');

    const next = display[index + 1];
    let whenOther: string | undefined;
    if (next !== undefined) {
      const other = byTool.get(next)!;
      const otherIntent = other.candidate.intents.find((id) => !candidate.intents.includes(id) && !WEAK.has(id));
      whenOther = otherIntent
        ? `要「${INTENT_BY_ID.get(otherIntent)?.label ?? otherIntent}」换 ${other.candidate.tool}`
        : `要 ${other.candidate.produces.join('/') || other.candidate.role} 换 ${other.candidate.tool}`;
    }

    /**
     * P0 重叠对：卡上的工具只要属于 19 对之一，就带上成对消歧。
     *
     * 不要求"另一个工具也进了候选"：重叠的风险正是模型**只看到一个**时才选错，
     * 等两个都进候选再提示已经晚了。文案本身成对写「A 用于 X / B 用于 Y」。
     */
    const disambiguation = DISAMBIGUATION_PAIRS
      .filter((pair) => pair.a === candidate.tool || pair.b === candidate.tool)
      // 只有另一半也在候选里才值得占正文预算：单侧出现时模型本来也不会二选一。
      .filter((pair) => ranked.slice(0, 10).includes(pair.a === candidate.tool ? pair.b : pair.a))
      .map((pair) => disambiguationFor(pair, candidate.tool));

    return {
      tool: candidate.tool,
      sourceId: candidate.sourceId,
      why,
      ...(whenOther ? { whenOther } : {}),
      ...(disambiguation.length > 0 ? { disambiguation } : {}),
    };
  });
  return cards;
}

/** 一对 P0 重叠的成对文案（当卡上的工具是其中之一时给出）。 */
export function disambiguationFor(pair: DisambiguationPair, tool: string): {
  withTool: string;
  useThis: string;
  useOther: string;
} {
  const isA = pair.a === tool;
  return {
    withTool: isA ? pair.b : pair.a,
    useThis: isA ? pair.aUse : pair.bUse,
    useOther: isA ? pair.bUse : pair.aUse,
  };
}
