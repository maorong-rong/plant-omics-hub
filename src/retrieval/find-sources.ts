/**
 * `hub_find_sources` —— 无状态"指路牌"：把一句自然语言问题映射到候选源与工具名。
 *
 * 它**不激活任何工具、不发任何上游请求、不替工具说"查无"**。
 * 排序规则、拒答文案、预算口径都按 `记录/20261029-hub_find_sources实现契约.md`。
 */

import { InvalidArgumentError } from '../core/errors.js';
import { truncateToBytes, utf8Bytes } from '../core/format.js';
import { currentMaxBytes, prefitBudget } from '../core/render-budget.js';
import { validateArgs } from '../core/invoke.js';
import type { ToolDefinition, ToolResult } from '../core/types.js';
import {
  INTENT_BY_ID,
  SOURCE_NAME_ALIASES,
  SOURCE_SEMANTICS,
  SPECIES_ALIASES,
  TOOL_CAPABILITIES,
  detectIdentifierNamespaces,
  detectIntents,
  inferSpeciesFromSources,
  detectSpecies,
  speciesSatisfies,
  type IntentId,
  type Semantics,
  type ToolCapability,
} from './capability-catalog.js';
import { detectOutside, type OutsideTag } from './outside-capabilities.js';
import { buildCandidateSets, type CandidatePlan, type PlanCandidate } from './plan.js';
import { rankSelection, type SelectionCard, type SelectionRanking } from './selection.js';

/** 输入侧完整回显上限（与公共层请求证据口径一致） */
const MAX_ECHO_BYTES = 1536;
const DISCLAIMER = '未探测上游；工具是否可用以上游实际响应为准。';
const TRUNCATE_MARKER = '…（正文已截断；请缩小问题范围）';

/**
 * 正文可用字节：先扣免责行、尾注与截断标记，再由 `finish` 统一兜底。
 *
 * 候选源列表按这个预算自己决定展示几个源并**明说还剩几个未展示**，
 * 而不是让 `finish` 在任意字符处切断（那样会静默丢掉排在后面的源）。
 */
function bodyBudgetFor(tail: string): number {
  const reserved = utf8Bytes(tail) + utf8Bytes(DISCLAIMER) + utf8Bytes(TRUNCATE_MARKER) + 3; // 3 = 三个换行
  return Math.min(prefitBudget(), currentMaxBytes() - reserved);
}
const SEMANTICS_RANK: Record<Semantics, number> = { 承诺: 0, 实测: 1, 示例非承诺: 2 };

/**
 * 把一组源按语义拆成「覆盖源」与「示例源」。
 *
 * `示例非承诺`（当前的 `icg`）是"只实测过玉米一例、不作承诺覆盖"，
 * 它**不能**和 `承诺`/`实测` 的源并列写进「有源覆盖（…）」——那会被读成"这个源承诺覆盖该物种"，
 * 而源的盲区原文就是「实为物种目录（约 540 物种），仅实测玉米；不提供按名称搜索」。
 * 这条口径（2026-10-31 已批）由 R1b 草稿仪器的 A2/F1 自检先抓出来，改的是实现不是量具。
 */
function splitBySemantics(ids: readonly string[]): { coverage: string[]; example: string[] } {
  const coverage: string[] = [];
  const example: string[] = [];
  for (const id of ids) {
    if (SOURCE_SEMANTICS[id]?.semantics === '示例非承诺') example.push(id);
    else coverage.push(id);
  }
  return { coverage, example };
}

/**
 * 「有源覆盖（…）」这句话的渲染器：**只许放 `承诺`/`实测` 源**；
 * `示例非承诺` 源单独成句、必须带「示例/仅实测」字样，不得并列进覆盖名单。
 */
function coverPhrase(ids: readonly string[]): string {
  const { coverage, example } = splitBySemantics(ids);
  const parts: string[] = [];
  if (coverage.length > 0) parts.push(`有源覆盖（${coverage.join('、')}）`);
  if (example.length > 0) parts.push(`示例源（${example.join('、')}，仅已验示例、非承诺覆盖）`);
  return parts.join('；');
}

export function normalize(text: string): string {
  return text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .toLowerCase()
    // `F. × ananassa` 的乘号是 Sm（数学符号），不在 \p{P} 里；杂交种名里它起分隔作用，
    // 不归成空格就永远匹配不上 `f ananassa` 这类缩写别名（2026-11-25 草莓空召回）。
    .replace(/[×✕]/g, ' ')
    .replace(/[\s\p{P}]+/gu, ' ')
    .trim();
}

/**
 * 弱意图：`catalog` 是"目录/发现"的**问法**（有哪些 / 列表 / 数据集），不是具体数据能力。
 *
 * 它必须保留（用户确实会问"某物种有哪些数据集"），但不能和一个具体意图等权：
 *   - 排序上：命中具体意图的工具优先于只命中 `catalog` 的工具；
 *   - 覆盖判定上：只命中 `catalog` 不算"答了这个问题"——C20「水稻基因有哪些 SNP 变异」
 *     曾被 `ic4r_gene_list`（目录型）当成候选，并写成"下一步：直接调它"。
 */
const WEAK_INTENTS: ReadonlySet<IntentId> = new Set<IntentId>(['catalog']);

/**
 * 「具体能力」意图：源必须真的提供这类数据，目录/详情型工具**不能**顶替。
 *
 * 用途与 `WEAK_INTENTS` 不同：`catalog` 只是"没识别出具体意图"的兜底，
 * 而这里列的是"用户明确点名要这类数据"（表达/变异/富集/结构注释…）。用户点了名的源
 * 只有目录工具时，不能拿目录当答案——`Plant Reactome 对水稻基因做 KEGG 富集`要的是富集，
 * 不是通路目录。反过来 `gene-search`/`gene-detail`/`id-convert`/`assembly` 这类"发现/换算"
 * 问法，目录型工具本来就能承接（`SCOD genome_id=1 对应哪个物种`由 genome_list 答）。
 */
const CAPABILITY_INTENTS: ReadonlySet<IntentId> = new Set<IntentId>([
  'singlecell', 'expression', 'variant', 'homolog', 'orthogroup', 'enrichment', 'synteny', 'interaction', 'sequence',
]);

/**
 * 问题是否**以标识符为键**（按精确 ID 查，而不是按物种/关键词浏览）。
 *
 * `any-by-id` 源（GWH 按组装号、InterPro 按 Pfam 号）不按物种覆盖，
 * 因此物种门对它们只有两种合法结论：
 *   - 问题确实给了标识符（accession / GWH 编号 / Pfam 号 / "编号"这类名词）→ 放行；
 *   - 否则不放行——它们答不了"某物种的某类数据"，放进来就是凑数。
 *
 * 这就是所有 `any-by-id` 源共用的通用规则，不针对某个题号。
 */
const IDENTIFIER_NOUN = /编号|登录号|accession|标识符|(^|[^a-z0-9])id([^a-z0-9]|$)/;
/** 形如 PF00319 / GWHAAAA00000000 / AT1G01010 的编号：字母段 + 至少三位数字。 */
const ACCESSION_LIKE = /(^|[^a-z0-9])[a-z]{2,}[_-]?\d{3,}([^a-z0-9]|$)/;
/**
 * 带序号的记录键：`study 1`、`实验 3`、`第 2 号项目`。
 * 这类问法给的是一条记录的精确句柄（AraGWAS 按 study_id 进入），与编号等价；
 * 不认它会让 any-by-id 源在"取 study 1 的元数据"上被判成没给 ID。
 */
const NUMBERED_RECORD = /(?:study|实验|项目|dataset|数据集)\s*[:：]?\s*\d+|第\s*\d+\s*(?:号|个)?\s*(?:study|实验|项目|数据集)|study\s*#\s*\d+/i;

export function isIdentifierKeyed(normalized: string): boolean {
  return IDENTIFIER_NOUN.test(normalized) || ACCESSION_LIKE.test(normalized)
    || NUMBERED_RECORD.test(normalized);
}

/**
 * 题级判据：这条请求是不是「分析/计算」而不是「查询」。
 *
 * 每条规则都要求**动作与对象同时出现**，不用"分析"这类单字兜底——
 * 单字兜底会把「有哪些做抗旱分析的基因」这种正常查询一起挡掉，
 * 而拒答正常查询的代价比漏挡一条分析请求大得多。
 *
 * 返回命中的规则名（原样进输出，让用户知道被判成了什么），未命中返回 undefined。
 */
const COMPUTATION_RULES: ReadonlyArray<{ rule: string; test: RegExp }> = [
  { rule: '设计/生成引物', test: /(设计|生成|开发)[^，。；,;]{0,6}(pcr\s*)?引物|引物设计/ },
  { rule: '绘制热图', test: /热图|heat\s*map/ },
  { rule: '三维结构预测', test: /三维结构|3d\s*结构|结构预测|蛋白结构/ },
  { rule: '比较基因组/共线性作图', test: /共线性图|比较基因组|circos|作图|画图|绘图/ },
  { rule: '差异表达分析', test: /差异表达分析|差异分析/ },
];

/**
 * 分句级「动作 + 对象」兜底：**动作在前、对象在后、相距不超过 20 字**。
 *
 * 为什么需要它：上面第一版正则只给 6 字窗口，真实问法
 * 「帮我设计一下水稻的抗旱基因 PCR 引物」里"设计"到"引物"隔了 12 字，
 * 于是 S-B5 没被拦住，`detectIntents` 按"引物"给出 `reference-gene`，
 * 用户问"设计引物"会被导向内参基因源——真实语料里已经发生过。
 *
 * 为什么是"动作在前"而不是双向：`引物设计`（对象+动作）由上面第一条规则覆盖；
 * 而「引物的设计文献」这类是查文献、不是让本服务设计，动作在后就不该判成计算任务。
 */
const COMPUTATION_ACTION_OBJECT: ReadonlyArray<{ rule: string; action: RegExp; object: RegExp }> = [
  { rule: '设计/生成引物', action: /(设计|生成|开发)/, object: /引物|primer/i },
  { rule: '绘制热图', action: /(画|绘制|做|出)/, object: /热图|heat\s*map/i },
  { rule: '三维结构预测', action: /(预测|建模|构建)/, object: /三维结构|3d\s*结构|蛋白结构/i },
  { rule: '差异表达分析', action: /(做|跑|开展)/, object: /差异表达分析|差异分析/i },
];

export function detectComputation(text: string): string | undefined {
  const flat = normalize(text);
  const direct = COMPUTATION_RULES.find((entry) => entry.test.test(flat));
  if (direct) return direct.rule;
  // 分句级兜底：normalize() 会把标点抹成空格，所以这里用**保标点**的轻量归一化再切分。
  const clauses = text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .toLowerCase()
    .split(/[，。；;！？!?,\n]/);
  for (const clause of clauses) {
    for (const entry of COMPUTATION_ACTION_OBJECT) {
      const pattern = new RegExp(`(?:${entry.action.source})[^，。；;]{0,20}(?:${entry.object.source})`, 'i');
      if (pattern.test(clause)) return entry.rule;
    }
  }
  return undefined;
}

interface Recognized {
  /** 原始问题（未归一化）：`when` 条件要按原文测，因为归一化会吃掉 : 和 - */
  readonly raw?: string;
  readonly species: string[];
  readonly intents: IntentId[];
  /**
   * **题面文字**认出的意图（不含编号命名空间的隐含意图，也不含 `intents` 里后补的）。
   * 用途：区分"用户明确要什么能力"与"这个编号是什么类型的记录"。
   */
  readonly explicitIntents: IntentId[];
  /**
   * 问题是否按**编号**为键。除了 `isIdentifierKeyed` 的词面判据，编号命名空间命中
   * （`GO:0003677`、`PO:0009012`、`1rwt`、`PWY-6554`）同样算——归一化会吃掉冒号/点，
   * 词面判据认不出这些形态，会把"给了精确编号"的题误判成"没给编号"。
   */
  readonly identifierKeyed: boolean;
  /** 问题里**被点名**的源（"Gramene 里查…"）。点名了就只答这个源。 */
  readonly sources: string[];
  /**
   * 分句视图：每个分句各自认到哪些物种与意图（G3b 分句绑定用）。
   * 单分句时为空数组——此时候选判据沿用全局集合，见 `selectCandidates`。
   */
  clauses: Clause[];
  readonly normalized: string;
}

/** 一个分句里认到的物种与意图，以及方案 ② 需要的步骤线索。 */
interface Clause {
  readonly species: string[];
  readonly intents: IntentId[];
  /** 该分句原文（保留用户写法，供候选集展示/审计）。 */
  readonly text: string;
  /** 显式连接词：先/再/最后。 */
  readonly cue?: 'first' | 'then' | 'last';
  /** 是否含指代/省略（“用它的”“这些 ID”“再查”）。 */
  readonly anaphora: boolean;
  /** 该分句点名的源；点名源作用域从整句降到分句。 */
  readonly namedSources: string[];
}

/**
 * 正则转义：把 `.*+?^${}()|[]\` 这类正则元字符变成字面量，供 `new RegExp` 使用。
 *
 * 现有 `SOURCE_NAME_ALIASES` 里没有元字符，所以这条路径**当下不会被触发**——正因如此
 * 更不能没有断言：它曾经被写坏（替换串写成了一段函数声明）而长期无人发现，只因为零调用点。
 * 断言见 `test/find-sources.test.ts` 的独立用例，来源见
 * `记录/20261030-检索层三条修复与R1前后对比.md` §五。导出是为了让断言真正调用到它，
 * 不是对外契约。
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 全大写书写才认的源名：这些词本身是普通英文单词，只有论文/库名的全大写形态才是点名。
 * `STRING 里 3702.P46290 的互作伙伴` 指的是 STRING 数据库；`a string of` 不是。
 */
const CASE_SENSITIVE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  string: ['STRING'],
};

/** 问题里被点名的源，按出现位置去重。 */
export function detectSourceNames(normalized: string, raw: string = normalized): string[] {
  const hits: Array<{ id: string; index: number }> = [];
  for (const [id, aliases] of Object.entries(SOURCE_NAME_ALIASES)) {
    for (const alias of aliases) {
      const query = escapeRegExp(alias);
      const match = new RegExp(query).exec(normalized);
      if (match) {
        hits.push({ id, index: match.index });
        break;
      }
    }
  }
  for (const [id, aliases] of Object.entries(CASE_SENSITIVE_ALIASES)) {
    for (const alias of aliases) {
      const at = raw.indexOf(alias);
      if (at >= 0 && !hits.some((hit) => hit.id === id)) hits.push({ id, index: at });
    }
  }
  return [...new Set(hits.sort((a, b) => a.index - b.index).map((hit) => hit.id))];
}

/**
 * 摘掉源名再识别物种。
 *
 * `WheatOmics` 里含 `wheat`、`Strawberry` 里含 `strawberry`，不摘就会被读成
 * "用户在问小麦/草莓"，于是 `WheatOmics 查玉米的变异位点` 会命中"小麦+玉米"，
 * 拿小麦的变异工具去答玉米 —— 用错物种作答比答不出来严重得多。
 */
export function stripSourceNames(normalized: string): string {
  let text = normalized;
  for (const aliases of Object.values(SOURCE_NAME_ALIASES)) {
    for (const alias of aliases) {
      text = text.split(alias).join(' ');
    }
  }
  return text;
}

/**
 * 把问题切成**分句**，每个分句各自认物种与意图（G3b 用）。
 *
 * 为什么按 `，。；;！？!?` 切、**不按顿号**：
 *   - 顿号是并列，不是分句。「小麦、水稻、玉米的表达」是一个整体，
 *     拆成三截会把"物种清单"与"意图"拆散，反而把合法问题误杀；
 *   - 逗号/分号/句号才是"这里换了一件事"的信号，
 *     「小麦的表达量，另外玉米的变异位点」正是靠它区分出"玉米问的是变异"。
 *
 * 物种省略时**继承上一个分句的物种**（「小麦的表达，还有变异位点」里
 * 第二分句没有物种，问的仍是小麦），否则会把省略主语的正常问法误杀。
 *
 * 只有一个分句时返回空数组：此时候选判据沿用全局集合。并列写法无法用分句表达，
 * 强行启用会误杀（「A、B、C 的 X 与 Y」这种问题没有分句边界）。
 */
function splitClauses(raw: string): Clause[] {
  const parts = raw
    .split(/[，。；;！？!?]/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length < 2) return [];

  const clauses: Clause[] = [];
  let inherited: string[] = [];
  for (const part of parts) {
    const normalized = normalize(part);
    // 编号命名空间也按分句认：`TraesCS…` 只出现在第一步时，第二步不该靠全局物种搭便车
    // 也不该因为分句没有物种就被 G3b 判成"分句不匹配"（两处都会把整题打成 0 候选）。
    const namespaced = detectIdentifierNamespaces(part);
    const species = mergeUnique(
      detectSpecies(stripSourceNames(normalized)).map((hit) => hit.species),
      namespaced.species,
    );
    const namedSourcesHere = mergeUnique(detectSourceNames(normalized, part), namespaced.sources);
    // 分句级别的同一兜底：`WheatPanRef 的 …` 摘掉源名后本分句没有物种，但点名单物种源
    // 本身是物种证据；不补上会让 G3b 判成"命中意图的分句没有物种" → 整题 0 候选。
    const sourced = species.length === 0 ? inferSpeciesFromSources(namedSourcesHere) : [];
    const intents = mergeUnique(detectIntents(normalized), namespaced.intents);
    if (species.length > 0) inherited = species;
    const cue = detectClauseCue(normalized);
    clauses.push({
      species: species.length > 0 ? species : (sourced.length > 0 ? sourced : inherited),
      intents,
      text: part,
      ...(cue ? { cue } : {}),
      anaphora: ANAPHORA_CLAUSE.test(normalized),
      namedSources: namedSourcesHere,
    });
  }
  return clauses;
}

/** 按出现顺序合并去重（保持确定性，便于逐字节对比）。 */
function mergeUnique<T>(base: readonly T[], extra: readonly T[]): T[] {
  const out = [...base];
  for (const item of extra) if (!out.includes(item)) out.push(item);
  return out;
}

/** 分句开头的显式连接词；单个“先”不算（“先天免疫”）。 */
const CUE_FIRST = /^(先|首先)(?!天)/;
const CUE_THEN = /^(再|然后|接着|随后|并用|再用|再取|再查)/;
const CUE_LAST = /^最后/;
/** 指代/省略：这些分句依赖前一步的输出。 */
const ANAPHORA_CLAUSE = /用(命中|它|该|这|上一步)|取第一个|这些\s*(id|编号|记录)|基于上一步|再(查|取|用)/i;

function detectClauseCue(normalized: string): 'first' | 'then' | 'last' | undefined {
  if (CUE_FIRST.test(normalized)) return 'first';
  if (CUE_LAST.test(normalized)) return 'last';
  if (CUE_THEN.test(normalized)) return 'then';
  return undefined;
}

function recognize(question: string, analysisTask = false): Recognized {
  const normalized = normalize(question);
  /**
   * 题级判定为"分析/计算"时**不做意图识别**（2026-11-01 后端负责人裁定）。
   *
   * 「帮我设计 PCR 引物」里有"引物"，`detectIntents` 会把它认成 `reference-gene`
   * （内参基因），映射层据此把用户导向内参基因源——这不是假设，真实语料里已经发生
   * （R1-13「帮我设计 PCR 引物」、S-B5「帮我设计一下水稻的抗旱基因 PCR 引物」）。
   * 所以硬排除不能靠"拒答文案"，必须**在意图识别之前**拦，且让 `recognized.intents` 为空：
   * 结构里留着错误意图，下游照样会误路由。
   */
  const intents = analysisTask ? [] : detectIntents(normalized);
  /**
   * 意图兜底：整句一个意图词都没命中、但明确提到「基因」时按 gene-search 处理。
   *
   * 反例（2026-10-30 自测 C1）：「Gramene 里查小麦的基因」——`基因` 不在任何意图关键词表里，
   * 结果 intents=[]，拒答退化成"物种在目录但没能识别出可用意图"，
   * 把真正的原因（点名的 gramene 不覆盖小麦）盖掉了。
   * 只在**零命中**时兜底，不动已识别出更具体意图的问法（同源/内参/变异照旧）。
   *
   * 2026-11-25 扩展到「只命中弱意图」：`Gramene 里水稻冷驯化相关基因有哪些` 会先命中
   * `catalog`（"有哪些"），于是旧的零命中兜底不触发，整题只剩弱意图、被判成"没答具体问题"。
   * 弱意图（catalog）不构成"已经识别出更具体意图"的证据，所以它单独出现时同样兜底。
   */
  if (!analysisTask && normalized.includes('基因')
    && intents.every((id) => WEAK_INTENTS.has(id))) {
    if (!intents.includes('gene-search')) intents.push('gene-search');
  }
  const namespaced = analysisTask
    ? { species: [], sources: [], intents: [] }
    : detectIdentifierNamespaces(question);
  const namedSources = mergeUnique(detectSourceNames(normalized, question), namespaced.sources);
  const explicitSpecies = mergeUnique(
    detectSpecies(stripSourceNames(normalized)).map((hit) => hit.species),
    namespaced.species,
  );
  return {
    raw: question,
    // 用户没写物种时，点名单物种源是有效的物种证据（见 SOURCE_ONLY_SPECIES）
    species: explicitSpecies.length > 0 ? explicitSpecies : inferSpeciesFromSources(namedSources),
    explicitIntents: [...intents],
    identifierKeyed: isIdentifierKeyed(normalized)
      || namespaced.sources.length > 0 || namespaced.intents.length > 0,
    intents: mergeUnique(intents, namespaced.intents),
    sources: namedSources,
    // 分句绑定本来就是"猜意图与物种的对应关系"，题级已判成非查询时不必猜
    clauses: analysisTask ? [] : splitClauses(question),
    normalized,
  };
}

/** 问题里的方向：谁被查（subject），查向谁（target）。 */
export interface Direction {
  readonly subject?: string;
  readonly target?: string;
}

/** "A 对应 B / 把 A 映射到 B" 里，B 前面的动词。 */
const TARGET_VERB = /(对应|映射到|比对到|转到|换到|换成)\s*$/;
/** "在 B 中/里/内" 的作用域标记。 */
const SCOPE_BEFORE = /在\s*$/;
const SCOPE_AFTER = /^(中|里|内)/;
/**
 * 没有"在"字时的作用域：`水稻中查找小麦基因的同源基因`。
 * 必须紧跟"查/找/搜/寻/浏览/检索"才算范围，否则 `小麦中的同源基因` 会被误当目标端。
 */
const SCOPE_AFTER_VERB = /^(中|里|内)\s*(查|找|搜|寻|浏览|检索|有)/;

/**
 * 判定查询方向。
 *
 * 为什么不能只看物种集合：`水稻基因对应小麦哪个同源` 会同时识别出水稻和小麦，
 * 集合无法表达"谁被查"。也不能只取第一个物种：`在水稻里找小麦的同源` 里，
 * 水稻先出现却是**目标**，小麦才是查询主体。
 *
 * 因此先看**方向标记**（`在X中/里`、`对应X`、`映射到X` 里的 X 是目标端），
 * 剩下的那个物种才是查询主体；没有方向标记时才退回"第一个出现的物种"。
 * 两个物种并列且无方向词（`小麦和水稻的同源`）→ 不判方向，只给 subject。
 */
export function resolveDirection(normalized: string): Direction {
  const spans = detectSpecies(normalized);
  if (spans.length === 0) return {};

  const targetSpan = spans.find((span) => {
    const before = normalized.slice(Math.max(0, span.index - 5), span.index);
    const after = normalized.slice(span.end, span.end + 3);
    const inScope = SCOPE_BEFORE.test(before)
      ? SCOPE_AFTER.test(after)
      : SCOPE_AFTER_VERB.test(after);
    return inScope || TARGET_VERB.test(before);
  });

  if (targetSpan) {
    // 查询主体优先取目标之前的那个物种（"小麦对应水稻"）；否则取另一个（"在水稻里找小麦"）
    const subject = spans.find((span) => span !== targetSpan && span.index < targetSpan.index)
      ?? spans.find((span) => span !== targetSpan);
    return { subject: subject?.species, target: targetSpan.species };
  }

  return { subject: spans[0]?.species };
}

interface Scored {
  readonly sourceId: string;
  readonly tool: ToolCapability;
  readonly intentHit: number;
  readonly speciesHit: number;
  /**
   * 该工具的源是否在**本会话加载的源**里（registry 启用集）。
   *
   * 2026-11-03 口径（负责人定 A 方案）：不在启用集的候选**不再被丢弃**——
   * 丢了对用户就是"能力被隐藏"，和"没接却说能做"是同一种欺骗的反面。
   * 正确做法是保留候选并标注「需订阅」。真正的禁令因此改成：
   * **不得出现未标注的不可调用工具**（RETR-12 由"不许提"改为"提了必须说明"）。
   */
  readonly installed: boolean;
}

interface Gap {
  readonly sourceId: string;
  readonly reason: string;
}
interface Clue {
  readonly sourceId: string;
  /**
   * 线索类别。
   *
   * `no-capability` = **该源覆盖了问题里的物种，但没有你问的那一类工具**。
   * 这一类必须与"不覆盖物种"分开渲染：前者换个源/换个问法还能查，后者本服务根本没接。
   * 不分类的后果（2026-10-30 自测实测）：「拟南芥的基因注释」把覆盖拟南芥的
   * `ensemblplants` 整段吞掉，拒答读起来像"拟南芥没人接"。
   */
  readonly kind?: 'no-capability';
  readonly reason: string;
}

/** 该工具命中了问题里的哪些意图（按问题意图顺序，去重）。 */
function matchedIntents(tool: ToolCapability, intents: readonly IntentId[]): IntentId[] {
  return intents.filter((id) => tool.intents.includes(id));
}

/** `catalog`（目录/发现）的排序权重：弱于任何具体能力，但保留它作为发现入口。 */
const CATALOG_MATCH_WEIGHT = 0.25;

/**
 * 工具与本次问题的**贴合度**（0–1）：命中意图的权重和 ÷ 该工具登记意图数。
 *
 * 解决的问题（检索评测 2026-11-13）：
 *   - 旧 k1 只看"是否命中任意意图"，于是 `expression_projects`（表达+目录）
 *     在"某基因的表达量"上按注册顺序压过 `expression_query`（C02）；
 *   - `wheatomics_variant_datasets` / `strawberry_catalog` 这类宽登记工具
 *     与只做一件事的查询工具同分，首推由注册顺序决定（C05/C14）。
 *
 * 规则是通用的：**登记越宽、问题越没用到它的宽口径，优先级越低**。
 * 不按题号、不按具体工具名写分支。
 */
function matchSpecificity(tool: ToolCapability, intents: readonly IntentId[]): number {
  if (tool.intents.length === 0) return 0;
  let score = 0;
  for (const id of matchedIntents(tool, intents)) {
    score += WEAK_INTENTS.has(id) ? CATALOG_MATCH_WEIGHT : 1;
  }
  return score / tool.intents.length;
}

/** 命中的**具体**意图数（不含 `catalog`），用于同贴合度时区分"多口径命中"与"单口径命中"。 */
function specificMatchCount(tool: ToolCapability, intents: readonly IntentId[]): number {
  return matchedIntents(tool, intents).filter((id) => !WEAK_INTENTS.has(id)).length;
}

/**
 * G1–G4 四道门 + 排序键。**纯函数**：同输入同输出，便于确定性测试。
 *
 * `enabledTools` 是"本服务实际注册了哪些工具"的名单：先求交再判门，
 * 未启用的源既不进候选、也不进缺口/线索（它不属于当前服务，说它"不覆盖"同样是噪音）。
 * 不传时按全量目录处理（只用于纯函数单测，生产装配必须传）。
 */
export function selectCandidates(
  found: Recognized,
  enabledTools?: readonly string[],
): { picked: Scored[]; gaps: Gap[]; clues: Clue[] } {
  const { species, intents } = found;
  const namedSources = found.sources;
  // 方向也要在"摘掉源名"的文本上判：`WheatOmics` 里的 `wheat` 会凭空造出一个物种 span。
  const direction = resolveDirection(stripSourceNames(found.normalized));
  /**
   * 真正的**链式**多步：分句之间有显式连接词（先/再/最后）或指代（"用它的""这些 ID"）。
   * 只按逗号切开的两句并列需求（"取蛋白序列，并给出变异位点"）不算链——
   * 它们的第二句不是第一步的消费者，按链放宽门会把"这一步根本不支持"的候选放进来。
   */
  const chained = found.clauses.length > 1
    && found.clauses.some((clause) => clause.cue !== undefined || clause.anaphora);
  const enabled = enabledTools ? new Set(enabledTools) : undefined;
  const wanted = new Set(intents);
  const scored: Scored[] = [];
  const gaps: Gap[] = [];
  const clues: Clue[] = [];
  /**
   * 「该源覆盖这些物种，但没有这些意图的工具」——按源归并，避免一源多工具刷屏。
   * 只在**没点名源**时收集：点名源的缺口由下游「点名来源没有这类工具」那行交代，
   * 两处都写就是同一个事实说两遍。
   */
  const capabilityGaps = new Map<string, { species: Set<string>; intents: Set<IntentId> }>();

  /**
   * 未覆盖物种否决——**只在识别物种全部没有源覆盖时整题不返回候选**。
   *
   * 2026-10-31 负责人口径：识别到的每个物种都必须有一条判定（有双命中候选就给源与工具，
   * 没有就明说"不在已接源覆盖范围"或"有源覆盖但缺这类能力"），**只有全部物种都无覆盖时
   * 才整题拒答**。不能因为其中一个物种没覆盖就把整题拒掉——那不是严谨，是把另一个物种
   * 的真实缺口藏起来（「小麦、玉米的表达与变异都要」之前就是这样丢掉玉米的）。
   *
   * 因此"混合"情形（部分覆盖、部分没有）不再否决，改由 `accountSpecies` 逐物种交代：
   * 覆盖到的给候选，没覆盖到的单独一行说明。拿小麦的工具答大豆这类错误仍被挡住——
   * 大豆单独出现时走下面全部否决的分支。
   *
   * 判据用 `speciesKnownInCatalog`（只算按物种查询的 scope，不算"按精确 ID"），
   * 因为"不限物种（按精确 ID）"不构成"覆盖了这个物种"的证据。
   */
  const uncoveredSpecies = species.filter((sp) => !speciesKnownInCatalog(sp));
  const vetoed = uncoveredSpecies.length > 0 && uncoveredSpecies.length === species.length;
  /** 按精确 ID 查（accession / 编号 / 命名空间号）——`any-by-id` 源唯一的合法放行条件。 */
  const identifierKeyed = found.identifierKeyed;

  // 按注册顺序遍历，天然实现 k3 平局键
  for (const tool of TOOL_CAPABILITIES) {
    /**
     * **不再与启用集求交**（2026-11-03 A 方案，替换 RETR-12 的旧形式）。
     *
     * 旧形式：没在本会话加载的源连候选都不进池，结果"库里有、本会话没装"这件事
     * 对用户完全不可见——那是隐藏能力。新形式：仍然算候选，但要带「需订阅」档位与
     * 加装路径；真正的禁令变成**不得出现未标注的不可调用工具**。
     */
    const installed = !enabled || enabled.has(tool.tool);
    const semantics = SOURCE_SEMANTICS[tool.sourceId];
    if (!semantics) continue;

    /**
     * 点名源限制：问题点名了源，就**只答这个源**。
     *
     * 「Gramene 里查小麦的基因」要的是 gramene 的覆盖结论；回一个 wheatomics 的
     * 工具是答非所问，还会让用户以为 Gramene 里有小麦。未被点名的源也不列成缺口——
     * 它们不覆盖小麦这件事与用户的提问无关，列出来只是噪音。
     *
     * 单分句按上句判（不变）。**多分句按分句判**（2026-11-25）：跨源链题的每一步
     * 各自点名一个源（「…再取一个伙伴的 UniProt 条目」），用整句点名集限制会把
     * 前一步的源（wheatomics_convert_gene_ids）一起挡掉，链就断在第一步。
     * 判据：只要**有一个命中该工具意图的分句**没点名源（或点的正是它），该工具就还
     * 属于某个步骤；所有命中意图的分句都点名了别的源时，才排除。
     */
    if (namedSources.length > 0 && !namedSources.includes(tool.sourceId)) {
      const intentClauses = found.clauses.filter((clause) =>
        clause.intents.some((id) => tool.intents.includes(id)));
      const belongsToStep = intentClauses.some((clause) =>
        clause.namedSources.length === 0
        || clause.namedSources.includes(tool.sourceId)
        // 「把 A 在 X 与 Y 的映射列出来」——分句点名的源是两个**端点**，映射工具可以来自第三个源
        // （ensemblplants_xrefs / gprofiler_convert / bar_search）。把 id-convert 分句当单源作用域
        // 会把映射工具本身挡掉（2026-11-25 回归：D044 的 ensemblplants_xrefs 掉出候选）。
        || clause.intents.includes('id-convert'));
      if (!belongsToStep) continue;
    }

    if (vetoed) {
      /**
       * `any-by-id` 源按精确 ID 作答，不声称覆盖任何物种：问题确实给了标识符时，
       * "该物种不在本服务目录"不能成为挡它的理由（GWH 按组装编号、InterPro 按 Pfam 号）。
       * 没给标识符时照旧否决——它们答不了"某物种的某类数据"。
       */
      if (semantics.policy === 'any-by-id' && identifierKeyed) {
        // 放行到下面的意图/物种门（G3 对"不限物种（按精确 ID）"恒匹配）
      } else if (namedSources.includes(tool.sourceId) && identifierKeyed) {
        // 点名源 + 精确 ID：用户明确要这个源按编号作答（`PDBe 里 UniProt P78348…` 是人蛋白，
        // 按物种覆盖口径会被"人类不在目录"整段否决，但该工具本来就是按 accession 查的）。
        // 没给编号时照旧否决——点名不是"用不相干的源凑数"的许可证。
      } else {
        // 同物种多源会被 dedup 合并，不会刷屏
        if (semantics.policy === 'coverage') {
          gaps.push({ sourceId: tool.sourceId, reason: `不覆盖物种：${uncoveredSpecies.join('、')}` });
        } else {
          clues.push({
            sourceId: tool.sourceId,
            reason: `按精确 ID 或已验示例才有结果，而问题问的是 ${uncoveredSpecies.join('、')}`,
          });
        }
        continue;
      }
    }

    /**
     * 物种未知、但问题按标识符为键：只有 `any-by-id` 源判得了。
     *
     * 物种门的意义是"该源覆盖不覆盖这个物种"；物种未知时按物种覆盖的工具一律判不了，
     * 列出来就是拿不相干的源凑数。Identifier-keyed 源不依赖物种，可以作答。
     */
    // 图谱可先列索引，点名动态目录可直接查库存。没有物种时只开放对应入口。
    const atlas = intents.includes('singlecell');
    if (!species.length && atlas && !tool.intents.includes('singlecell')) continue;
    if (species.length === 0 && !atlas && identifierKeyed && semantics.policy !== 'any-by-id'
      // 点名源例外：`GXA 实验 E-MTAB-2137`、`JASPAR 的 MA0005.3` 里编号属于该源自己的命名空间，
      // 不需要物种就能判"该源的这条记录能答"。未点名时照旧只放 any-by-id 源。
      && !namedSources.includes(tool.sourceId)) continue;

    /**
     * 反过来：`any-by-id` 源只在问题给出标识符时才是候选——**但工具自己声明了
     * 不要求编号时例外**（欧洲 PMC 关键词检索、BLAST 序列提交、AraGWAS 关键词搜 study）。
     *
     * 「水稻某个 locus 的功能注释」不是按 Pfam 号取 HMM，InterPro 混进来会变成
     * 误选（评测 C17/C27）；它自己的盲区就写着"不返回任何物种的基因/蛋白/注释数据"。
     * 源级策略不能覆盖工具级事实：关键词检索工具没有 ID 也能答（审计 §7 的 EPM-Q01）。
     */
    if (semantics.policy === 'any-by-id' && !identifierKeyed
      && tool.identifierRequired !== false) continue;
    // 关键词/序列型 any-by-id 工具：登记了输入形态就要求问题里真的有这种输入。
    if (semantics.policy === 'any-by-id' && tool.inputHint !== undefined
      && !tool.inputHint.test(found.normalized) && !tool.inputHint.test(found.raw ?? '')) continue;

    // G1 意图级明确不做——但只有"这个工具本来可能覆盖该问题"时才算缺口。
    // 否则 strawberry 的"模糊搜索"禁令会在"小麦基因"这种问题上冒出来，纯噪音。
    const speciesRelevant = species.length === 0
      || (tool.speciesScope.query ?? []).some((sc) => species.some((sp) => speciesSatisfies(sp, sc)));
    // 意图也要相关：gwh 的"按区间检索"禁令不该在"玉米变异"里冒出来——
    // gwh 本来就没有变异工具，把它列成缺口等于暗示"差一点就能查"。
    const intentRelevant = intents.length === 0 || tool.intents.some((id) => wanted.has(id));
    if (speciesRelevant && intentRelevant) {
      // 两道条件都要满足才挡：意图在 blocks 里，**且**问题确实在问 when 描述的模式。
      // 只看意图会把「按基因 ID 取序列」当成「按区间取序列」误杀。
      const excluded = tool.hardExcludes?.find((entry) => {
        if (!entry.blocks.some((id) => wanted.has(id))) return false;
        // when 必须对**原始问题**测试，不能对归一化文本：
        // normalize() 会把 ":" 和 "-" 换成空格，"Chr1A:100-200" 就变成 "chr1a 100 200"，
        // 坐标形态的正则永远匹配不上（这里踩过）。
        if (entry.when !== undefined && !entry.when.test(found.normalized) && !entry.when.test(found.raw ?? '')) {
          return false;
        }
        /**
         * 多步题按**分句**判：别的步骤问的东西不能否掉这一步。
         *
         * 反例（2026-11-26 GPF-Q03）：「用 g:Orth 映射到水稻，再做 GO 富集（gSCS）」——
         * gprofiler_enrich 自己的禁令只挡"注释/互作/同源"，而"同源"来自**另一步**；
         * 全局意图集判会把富集工具整条否掉，链就断在第二步。
         * 判据：只有当**命中该工具意图的分句**里也出现了被挡意图时，才算明确不做。
         */
        if (found.clauses.length > 1) {
          const toolIntentClauses = found.clauses.filter((clause) =>
            clause.intents.some((id) => tool.intents.includes(id)));
          if (toolIntentClauses.length > 0) {
            return toolIntentClauses.every((clause) =>
              entry.blocks.some((id) => clause.intents.includes(id)));
          }
        }
        return true;
      });
      if (excluded) {
        gaps.push({ sourceId: tool.sourceId, reason: `明确不做：${excluded.rule}` });
        continue;
      }
    }

    // G2 意图门
    const intentHit = intents.filter((id) => tool.intents.includes(id)).length;
    if (intents.length > 0 && intentHit === 0) {
      /**
       * 源覆盖了这个物种、却没有这一类的工具——**必须留痕**，不能静默 continue。
       *
       * 现状（2026-10-30 自测）：「拟南芥的基因注释」里 annotation 只有 wheatomics/ic4r，
       * 两者都不覆盖拟南芥；真正覆盖拟南芥的 ensemblplants 没有 annotation 能力，
       * 于是在这里被跳过，最后拒答只列"拟南芥不在 wheatomics、ic4r 覆盖范围"，
       * 读者得到的是"拟南芥没人接"的错误结论。
       */
      if (namedSources.length === 0 && species.length > 0 && speciesRelevant) {
        const query = tool.speciesScope.query ?? [];
        // 「不限物种（按精确 ID）」不构成"覆盖了这个物种"的证据——gwh 的 scope 恒匹配，
        // 拿它说"gwh 覆盖拟南芥"是假话（同一判据见 speciesKnownInCatalog）。
        const hitSpecies = semantics.policy === 'any-by-id'
          ? []
          : species.filter((sp) => query.some((sc) => sc !== '不限物种（按精确 ID）' && speciesSatisfies(sp, sc)));
        if (hitSpecies.length > 0) {
          /**
           * 只在**该源整体上**没有这类能力时才记"没有这类工具"。
           *
           * 反例（R1b 的 E2，2026-10-31 实跑）：「小麦同源基因对应玉米」——
           * wheatomics 的 `search_known_genes` 没有 homolog 意图，于是记下
           * "wheatomics 覆盖 小麦，但没有「同源」类工具"，而它**明明有**
           * `wheatomics_cross_species_homologs`（那个工具是被目标端门挡下的）。
           * 两句话同屏出现就是自相矛盾：一句说方向不匹配、一句说没有这个能力。
           */

          // 2026-11-03：这里**不再**按 enabled 过滤。本会话没加载该源时它明明有这类能力，
          // 过滤掉就会写出"覆盖但没这个能力"的假话——D7 的 ② 档正是这个病的另一面。
          const sourceHasIntent = TOOL_CAPABILITIES.some((capability) => capability.sourceId === tool.sourceId
            && capability.intents.some((id) => wanted.has(id)));
          if (sourceHasIntent) continue;
          const entry = capabilityGaps.get(tool.sourceId)
            ?? { species: new Set<string>(), intents: new Set<IntentId>() };
          for (const sp of hitSpecies) entry.species.add(sp);
          for (const id of intents) if (!tool.intents.includes(id)) entry.intents.add(id);
          capabilityGaps.set(tool.sourceId, entry);
        }
      }
      /**
       * 多步题的点名源**发现入口**：不能因为"这一步的意图对不上这个工具"就整段消失。
       *
       * 反例（2026-11-26 D058）：`SAMC012933 来自什么物种…再用这个物种名去 ICG 找内参基因研究`
       * 的第二分句要 `reference-gene`，ICG 的 `icg_species_list` 只登记 `catalog`
       * （它就是"ICG 里有哪些物种"的入口，是把物种名接进 ICG 的桥），于是链在第二步断掉。
       * 判据：多分句 + 用户点名该源 + 该工具是 discover 角色（目录/入口）。只补候选，
       * 不改它的意图，也不承诺它能答具体能力——排序仍按 catalog 弱意图处理。
       */
      if (namedSources.includes(tool.sourceId) && chained
        && tool.step.role === 'discover'
        // 只补**目录/入口**型发现工具（登记意图全是 catalog）；`jaspar_motifs` 这种
        // 登记 tf 的工具不因为"用户点名了 JASPAR"就被塞进"扫描启动子"题。
        && tool.intents.length > 0 && tool.intents.every((id) => WEAK_INTENTS.has(id))) {
        scored.push({ sourceId: tool.sourceId, tool, intentHit: 0, speciesHit: 0, installed });
      }
      continue;
    }

    /**
     * G3b 分句绑定（**只在问题真的有分句时**启用；单分句与带 hint 时关掉）。
     *
     * 反例驱动：「小麦的表达量，另外玉米的变异位点」——全局物种集是 {小麦, 玉米}，
     * 而 wheatomics 的变异工具只要"命中维度非空"就放行（小麦来自另一个分句），
     * 于是拿小麦的变异工具去答玉米。集合交集在这里把"用户问的是哪个物种"糊过去了。
     *
     * 判据：命中意图的那一分句里的物种，必须**全**落在该工具的物种范围（query 或 target）内。
     * 分句没有物种时不算通过——物种未知时不许靠另一个分句的物种搭便车。
     */
    if (found.clauses.length > 0 && species.length > 0) {
      const intentClauses = found.clauses.filter((clause) => clause.intents.some((id) => tool.intents.includes(id)));
      const declaredScope = (tool.speciesScope.query ?? []).length + (tool.speciesScope.target ?? []).length;
      /**
       * 不声明物种范围的工具（Europe PMC 的文献检索、QuickGO 的本体术语、NCBI BLAST 的远端作业、
       * InterPro 的 Pfam 号）本来就不按物种判覆盖；`allows()` 对它们恒为 false，会让多分句题
       * 一律判成"分句不匹配"（EPM-Q01/Q03 就是这样被挡成 0 候选的）。物种无关的工具跳过这一门。
       */
      if (declaredScope > 0 && intentClauses.length > 0
        // `any-by-id` 工具按编号作答，物种范围不是判据：它登记 query 只是"实测过哪些
        // 物种"，不是"只答这些物种"。拿分句物种否掉它，会让「Planteome 里拟南芥
        // AT4G32150 的注释」在物种门之前就被挡（X016 实测）。
        && semantics.policy !== 'any-by-id') {
        const allows = (sp: string): boolean => {
          const query = tool.speciesScope.query ?? [];
          const target = tool.speciesScope.target ?? [];
          return query.some((sc) => speciesSatisfies(sp, sc)) || target.some((sc) => speciesSatisfies(sp, sc));
        };
        /**
         * 命中意图的分句没写物种时：整题只识别出**一个**物种才允许用它兜底。
         * 多物种题（「小麦的表达，另外玉米的变异」）仍然必须由分句自己说清，
         * 否则就是拿一个分句的物种给另一个分句搭便车。
         */
        const singleSpecies = species.length === 1 ? species[0]! : undefined;
        const bound = intentClauses.some((clause) =>
          (clause.species.length > 0 ? clause.species : (singleSpecies ? [singleSpecies] : []))
            .every((sp) => allows(sp)));
        if (!bound) {
          const asked = [...new Set(intentClauses.flatMap((clause) => clause.species))];
          const declared = (tool.speciesScope.query ?? []).join('/') || '未声明';
          gaps.push({
            sourceId: tool.sourceId,
            reason: `分句不匹配：命中意图的那一分句问的是 ${asked.length > 0 ? asked.join('、') : '未指定物种'}`
              + `，不在该工具的物种范围（${declared}）内`,
          });
          continue;
        }
      }
    }

    // G3 物种门（只对 query 判定；target 交给 G4）
    let speciesHit = 0;
    /**
     * 不声明物种范围的工具是**物种无关**的：QuickGO 的本体术语（按 GO 号）、
     * PANTHER 的 GO 注释、Europe PMC 的文献、InterPro 的 HMM、NCBI BLAST 的作业。
     * 它们没有"覆不覆盖该物种"这回事；用 coverage 政策判它们，会因 `scope=[]`
     * 落到"不覆盖物种"分支（X017 的 quickgo_term 就是这样被挡掉的）。
     * 判据是目录事实（query 与 target 都为空），不是工具名白名单。
     */
    const declaredSpeciesScope = (tool.speciesScope.query ?? []).length
      + (tool.speciesScope.target ?? []).length;
    if (species.length > 0 && declaredSpeciesScope > 0) {
      const scope = tool.speciesScope.query ?? [];
      const hitSpecies = species.filter((sp) => scope.some((sc) => speciesSatisfies(sp, sc)));
      if (hitSpecies.length > 0) {
        speciesHit = hitSpecies.length;
      } else if (semantics.policy === 'coverage') {
        const declared = scope.length > 0 ? scope.join('/') : '未声明';
        const boundary = tool.blindSpots[0] ? `；已知边界：${tool.blindSpots[0].slice(0, 40)}` : '';
        gaps.push({
          sourceId: tool.sourceId,
          // 点名源要给出**它自己的覆盖范围**，否则用户只知道"不行"、不知道"为什么不行"
          reason: namedSources.includes(tool.sourceId)
            ? `点名来源未覆盖物种：${species.join('、')}（该源声明的物种范围是 ${declared}${boundary}）`
            : `不覆盖物种：${species.join('、')}`,
        });
        continue;
      } else if (semantics.policy === 'example-only') {
        // 同源不同域的示例不能相互担保，例如已验拟南芥表达不代表有拟南芥变异面板。
        const examples = scope.length ? scope : (semantics.example ?? []);
        clues.push({ sourceId: tool.sourceId, reason: `示例已验物种为 ${examples.join('、')}，${species.join('、')} 未验` });
        continue;
      } else if (semantics.policy === 'any-by-id' && tool.identifierRequired === false) {
        /**
         * 关键词型 any-by-id 工具**声明了物种范围**时，仍要过物种门：
         * `aragwas_search` 是关键词检索（不要求 ID），但它只覆盖拟南芥；
         * 「玉米变异」「水稻 SNP」把它放进来是拿一个查不到该物种的库凑数
         * （2026-11-26 回归：两条旧用例从拒答变成有候选）。按编号取记录的工具
         * 不受这条限制——编号本身已经限定了记录归属。
         */
        gaps.push({
          sourceId: tool.sourceId,
          reason: namedSources.includes(tool.sourceId)
            ? `点名来源未覆盖物种：${species.join('、')}（该源声明的物种范围是 ${scope.join('/')}）`
            : `不覆盖物种：${species.join('、')}`,
        });
        continue;
      }
      // any-by-id：意图必须识别；问题按精确 ID 为键时才放行（见 `isIdentifierKeyed`）。
      // "按精确 ID、不限物种"不构成"覆盖了这个物种"的证据，没给 ID 时列进来就是凑数。
      if (semantics.policy === 'any-by-id'
        && (intents.length === 0 || (uncoveredSpecies.length > 0 && !identifierKeyed))) continue;
    }

    /**
     * G4 方向门（按**方向标记**判，不按集合交集判）。
     *
     * 反例驱动：「水稻基因对应小麦哪个」在集合上同时命中 query 与 target，
     * 交集判据永远放行；「在水稻里找小麦的同源」则反过来，水稻先出现却是目标。
     * 所以方向由 `resolveDirection` 从方向短语解析，集合只用来校验。
     */
    if (species.length > 0 && tool.speciesScope.target) {
      const query = tool.speciesScope.query ?? [];
      const toolTarget = tool.speciesScope.target;
      if (!direction.subject) {
        gaps.push({
          sourceId: tool.sourceId,
          reason: `方向未定：只识别到目标物种${direction.target}，缺查询主体`,
        });
        continue;
      }
      const subjectOk = query.some((sc) => speciesSatisfies(direction.subject!, sc));
      if (!subjectOk) {
        gaps.push({
          sourceId: tool.sourceId,
          reason: `方向相反：该工具从${query.join('/')}查向${toolTarget.join('/')}，而问题里的查询主体是${direction.subject}`,
        });
        continue;
      }
      /**
     * 逐物种校验目标域（不只是 direction.target）。
     *
     * 反例：「小麦和玉米的同源基因」——并列写法没有方向词，`direction.target` 是空的，
     * 只校验"小麦在 query 域"就放行了，而玉米既不在 query 域也不在 target 域。
     * 同源类工具只能答"小麦 → 水稻/拟南芥"，提到玉米就该判"目标物种不覆盖"。
     */
    /**
     * 绑定判据：**同一分句**里既有同源关键词、又有该物种。
     *
     * 为什么按分句，而不是"关键词后 N 字内"：
     *   - 「小麦和玉米的同源基因」玉米在关键词**之前**，只向后找会漏；
     *   - 「小麦同源基因，另外玉米内参基因有哪些」玉米在另一个分句（内参意图），
     *     不该因为"离得近"就算成同源的目标物种，否则会误杀正常的多意图问题。
     */
    const clauses = (found.raw ?? '').split(/[，。；;！？!?]/);
    const boundSpecies = new Set<string>();
    if (direction.target) boundSpecies.add(direction.target);
    for (const clause of clauses) {
      if (!/同源|对应|映射|ortholog|homolog/i.test(clause)) continue;
      const clauseNormalized = normalize(clause);
      for (const sp of species) {
        if ((SPECIES_ALIASES[sp] ?? []).some((alias) => clauseNormalized.includes(normalize(alias)))) {
          boundSpecies.add(sp);
        }
      }
    }
      const outsideTarget = [...boundSpecies].filter((sp) => {
        const inQuery = query.some((sc) => speciesSatisfies(sp, sc));
        const inTarget = toolTarget.some((sc) => speciesSatisfies(sp, sc));
        return !inQuery && !inTarget;
      });
    if (outsideTarget.length > 0) {
      gaps.push({
        sourceId: tool.sourceId,
        reason: `目标物种不覆盖：该工具目标端只有${toolTarget.join('/')}，不含${outsideTarget.join('、')}`,
      });
      continue;
    }
    if (direction.target && !toolTarget.some((sc) => speciesSatisfies(direction.target!, sc))) {
        gaps.push({
          sourceId: tool.sourceId,
          reason: `目标物种不覆盖：该工具目标端只有${toolTarget.join('/')}，不含${direction.target}`,
        });
        continue;
      }
    }

    if (intents.length === 0 && species.length === 0) continue;
    scored.push({ sourceId: tool.sourceId, tool, intentHit, speciesHit, installed });
  }

  /**
   * 只命中弱意图（`catalog`）不算答了具体问题。
   *
   * 反例（检索评测 C20）：「水稻某个基因上有哪些 SNP 变异位点」只命中 `catalog`
   * （"有哪些"），于是把 `ic4r_gene_list` 当候选，正文还写"下一步：直接调它"——
   * 用户照着调一次，拿到的是与变异无关的 locus 清单。
   *
   * 判据：问题里出现了具体意图，而所有候选都只命中弱意图 → 这些候选不构成覆盖，
   * 清空并把"覆盖该物种但没有这类工具"记成能力线索，走拒答解释。
   */
  /**
   * 命中只来自**编号命名空间的隐含意图**（`LOC_Os…`→gene-detail、`PTHR…`→annotation）、
   * 而用户明确要的具体能力一个都没被覆盖时，这些候选不算答了问题。
   *
   * 反例：`Plant Reactome 里水稻 PHYB（LOC_Os03g19590）在干旱处理下的表达量是多少`
   * 只靠 `LOC_Os` 推出的 gene-detail 命中 `plantreactome_gene_pathways`，用户问的却是表达量
   * ——把"编号是什么类型"当成"源能答什么"。只要任一候选覆盖了显式能力就不触发。
   *
   * **多步题（≥2 个分句）不启用这条过滤**：链上的"查详情/取记录/换编号"步骤经常只由
   * 编号命名空间隐含意图支撑（`AT2G37640 先查组装与位置，再取蛋白序列` 的第一步、
   * `先找项目再查表达` 的前置步骤）。用整题的显式意图过滤会把链的前置工具整段丢掉，
   * 链就断在第一步——这是"排序"问题，不该用"过滤"解决。单步题照旧过滤，
   * 保证「AT1G65480 有哪些互作伙伴」不把取记录工具混进候选。
   */
  const explicitCapabilityWanted = found.explicitIntents.filter((id) => CAPABILITY_INTENTS.has(id));
  if (explicitCapabilityWanted.length > 0 && !chained) {
    /**
     * 用户明确要了具体能力时，**只保留命中显式意图的候选**；编号命名空间的隐含意图
     * 不足以独立撑起候选，也不该把同实体的无关工具（基因详情/注释）混进来。
     *
     * 反例：`拟南芥 AT1G65480 这个蛋白有哪些互作伙伴` —— `AT1G…` 推出的 gene-detail
     * 会把 uniprot/ensemblplants 的取记录工具拉进互作题的候选里（interaction-intent 测试）；
     * `Plant Reactome 里 PHYB 的表达量` 只靠 `LOC_Os` 推出的 gene-detail 命中通路工具，
     * 而用户要的是表达量——一个都没覆盖显式能力时清空，交给拒答解释。
     * `catalog` 这类弱意图不算"显式能力"，所以"只问有哪些"的题不受影响。
     */
    const strongExplicit = new Set(found.explicitIntents.filter((id) => !WEAK_INTENTS.has(id)));
    const kept = scored.filter((hit) => hit.tool.intents.some((id) => strongExplicit.has(id)));
    scored.length = 0;
    scored.push(...kept);
  }

  const specificWanted = intents.filter((id) => !WEAK_INTENTS.has(id));
  const hasSpecificPick = scored.some((hit) =>
    matchedIntents(hit.tool, intents).some((id) => !WEAK_INTENTS.has(id)));
  /**
   * 点名源时不按"只命中弱意图"清空：`Plant Reactome 里水稻通路 R-OSA-…：参与者里有哪些基因`
   * 里具体的 `基因搜索` 由另一个分句/另一源承接，用户点名的源只登记了 `目录` 能力
   * （plantreactome_pathway 就是取一条通路记录）。清空等于"用户点名的源明明能答却不给"。
   * 未点名时照旧清空——"水稻某个基因有哪些 SNP"必须拒答（C20 的规则不能松）。
   */
  const uncoveredCapability = specificWanted.some((id) => CAPABILITY_INTENTS.has(id)
    && !scored.some((hit) => hit.tool.intents.includes(id)));
  /** 只看**题面明确写出**的意图：编号命名空间的隐含意图不构成"答了用户要的能力"。 */
  const hasExplicitSpecificPick = scored.some((hit) =>
    matchedIntents(hit.tool, found.explicitIntents).some((id) => !WEAK_INTENTS.has(id)));
  /**
   * 只命中弱意图（catalog）时清空候选，分两种情形：
   *
   * - **没点名源**：照旧清空——"水稻某个基因有哪些 SNP"必须拒答（C20 的规则不能松）。
   * - **点名了源**：`Plant Reactome 里水稻通路 R-OSA-…：参与者里有哪些基因` 里，点名的源
   *   只有 `目录` 工具（plantreactome_pathway 就是取一条通路记录），具体能力由另一个分句在问
   *   ——清空等于"用户点名的源明明能答却不给"。但若明确要的是它没有的具体能力
   *   （富集/表达/变异/同源…），目录工具不能顶替，此时仍清空（`Plant Reactome 做 KEGG 富集` 必须拒）。
   */
  const clearOnWeakOnly = namedSources.length === 0
    ? !hasSpecificPick
    : (!hasExplicitSpecificPick && uncoveredCapability);
  if (specificWanted.length > 0 && scored.length > 0 && clearOnWeakOnly) {
    for (const hit of scored) {
      const semantics = SOURCE_SEMANTICS[hit.sourceId]!;
      // any-by-id 源不按物种覆盖，说"覆盖 X 但没有这类工具"是假话；只丢候选，不留线索
      if (semantics.policy === 'any-by-id') continue;
      const entry = capabilityGaps.get(hit.sourceId)
        ?? { species: new Set<string>(), intents: new Set<IntentId>() };
      const scope = hit.tool.speciesScope.query ?? [];
      for (const sp of species) {
        if (scope.some((sc) => sc !== '不限物种（按精确 ID）' && speciesSatisfies(sp, sc))) entry.species.add(sp);
      }
      for (const id of specificWanted) if (!hit.tool.intents.includes(id)) entry.intents.add(id);
      if (entry.species.size > 0 && entry.intents.size > 0) capabilityGaps.set(hit.sourceId, entry);
    }
    scored.length = 0;
  }

  for (const [sourceId, entry] of capabilityGaps) {
    const speciesList = [...entry.species].join('、');
    const labels = [...entry.intents].map((id) => INTENT_BY_ID.get(id)?.label ?? id).join('、');
    // 示例非承诺的源不许写成"覆盖 X"：它只实测过少数例子，说"覆盖"会被读成承诺覆盖。
    const exampleOnly = SOURCE_SEMANTICS[sourceId]?.semantics === '示例非承诺';
    clues.push({
      sourceId,
      kind: 'no-capability',
      reason: exampleOnly
        ? `示例源仅已验示例（非承诺覆盖 ${speciesList}），没有「${labels}」类工具`
        : `覆盖 ${speciesList}，但没有「${labels}」类工具`,
    });
  }

  const dedup = <T extends { sourceId: string; reason: string }>(items: T[]): T[] => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const key = `${item.sourceId}|${item.reason}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  const namedSourceSet = new Set(namedSources);
  return {
    picked: scored.sort((a, b) =>
      /**
       * k-1 点名源优先：用户点名了某个库，就把**该库**的工具排在前面。
       *
       * 题面既然写了 `PDBe`/`PlantCyc`，用户要的就是那个库的答案；候选池里同意图的
       * 其它源再多也不该把它挤到后面（2026-11-25 实测：PDB-Q01 的 pdbe_search_structures
       * 在 15 个候选里排到 R9，虽然召回进池了但 top-5 看不到）。
       * 只改排序、不改候选集：未点名的源仍在 `raw.candidates` 里（v2.2 口径不变）。
       */
      (namedSourceSet.has(b.sourceId) ? 1 : 0) - (namedSourceSet.has(a.sourceId) ? 1 : 0)
      /**
       * k0 显式意图优先：**题面写出来的**意图先于编号命名空间的隐含意图。
       *
       * 反例（2026-11-25）：`先找小麦干旱胁迫的表达谱项目，再查 TraesCS1A02G045300.1 在
       * 这些项目里的表达量` 里，`TraesCS…` 推出的 gene-detail 让 `wheatomics_gene_detail`
       * 与 `wheatomics_expression_query` 同分，靠注册顺序把"取表达量"挤出 top-5。
       * 编号只说明"这是什么类型的记录"，用户问的能力才是排序主键。
       */
      || matchSpecificity(b.tool, found.explicitIntents) - matchSpecificity(a.tool, found.explicitIntents)
      || specificMatchCount(b.tool, found.explicitIntents) - specificMatchCount(a.tool, found.explicitIntents)
      // k1 贴合度降序：命中具体意图、且工具登记不宽者优先（替代旧的"是否命中任意意图"布尔键）
      || matchSpecificity(b.tool, intents) - matchSpecificity(a.tool, intents)
      // k2 命中的具体意图数降序（多口径命中优先，如"整文件下载"同时命中 sequence+assembly）
      || specificMatchCount(b.tool, intents) - specificMatchCount(a.tool, intents)
      // k3 语义等级升序
      || SEMANTICS_RANK[SOURCE_SEMANTICS[a.sourceId]!.semantics] - SEMANTICS_RANK[SOURCE_SEMANTICS[b.sourceId]!.semantics]
      // k4 注册顺序（稳定排序，靠原数组次序）
      || 0,
    ),
    gaps: dedup(gaps),
    clues: dedup(clues),
  };
}

/** 源级聚合：一个源只出现一次，工具名合并。 */
interface Grouped {
  readonly sourceId: string;
  readonly semantics: Semantics;
  readonly tools: string[];
  readonly intentLabels: string[];
  readonly allIntents: string[];
  readonly speciesLabels: string[];
  readonly blindSpots: string[];
  readonly rank: number;
  /** 该源是否在**本会话加载的源**里；false 时要标「需订阅」并给加装路径（2026-11-03 A 方案） */
  readonly installed: boolean;
}

function groupBySource(picked: Scored[]): Grouped[] {
  const order: string[] = [];
  const map = new Map<string, Grouped>();
  for (const hit of picked) {
    const existing = map.get(hit.sourceId);
    const semantics = SOURCE_SEMANTICS[hit.sourceId]!.semantics;
    // 命中意图（用于 Shape A 的"命中：意图="行）
    const hitIntentLabels = hit.tool.intents
      .filter((id) => hit.intentHit > 0 && INTENT_BY_ID.has(id))
      .map((id) => INTENT_BY_ID.get(id)!.label);
    // 该工具**全部**意图（用于 Shape B 的"可用意图"行；意图未识别时命中集为空）
    const allIntentLabels = hit.tool.intents
      .filter((id) => INTENT_BY_ID.has(id))
      .map((id) => INTENT_BY_ID.get(id)!.label);
    const intentLabels = hitIntentLabels;
    const speciesLabels = hit.tool.speciesScope.query ?? [];
    if (!existing) {
      order.push(hit.sourceId);
      map.set(hit.sourceId, {
        sourceId: hit.sourceId,
        semantics,
        tools: [hit.tool.tool],
        intentLabels: [...new Set(intentLabels)],
        allIntents: [...new Set(allIntentLabels)],
        speciesLabels: [...speciesLabels],
        blindSpots: [...hit.tool.blindSpots],
        rank: (hit.intentHit > 0 ? 1 : 0) + (hit.speciesHit > 0 ? 1 : 0),
        installed: hit.installed,
      });
      continue;
    }
    // 合并：同一源的多个工具合成一条
    const merged: Grouped = {
      ...existing,
      tools: [...existing.tools, hit.tool.tool],
      intentLabels: [...new Set([...existing.intentLabels, ...intentLabels])],
      allIntents: [...new Set([...existing.allIntents, ...allIntentLabels])],
      speciesLabels: [...new Set([...existing.speciesLabels, ...speciesLabels])],
      blindSpots: [...new Set([...existing.blindSpots, ...hit.tool.blindSpots])],
      rank: Math.max(existing.rank, (hit.intentHit > 0 ? 1 : 0) + (hit.speciesHit > 0 ? 1 : 0)),
    };
    map.set(hit.sourceId, merged);
  }
  /**
   * 顺序 = `installedPicked` 的首次出现顺序，**不再按 rank 重排**。
   *
   * `rank`（意图+物种命中数）是排序的粗粒度版本；本地重排（selection.ts）已把
   * 点名源/编号形状/链上位置算进顺序。这里再按 rank 排一次会把重排结果打回去，
   * 实测 NBL-Q01 的 ncbiblast_submit 已被重排到第 1，却因 rank 只有 1 又被
   * plantreactome（rank 2）挤到后面。rank 只保留在结构里供消费方核对，不再排序。
   */
  return order.map((id) => map.get(id)!);
}


/** 该物种是否被目录里任一工具声明覆盖（不含 any-by-id 的"不限物种"）。 */
export function speciesKnownInCatalog(species: string): boolean {
  return TOOL_CAPABILITIES.some((tool) =>
    (tool.speciesScope.query ?? []).some((scope) => scope !== '不限物种（按精确 ID）' && speciesSatisfies(species, scope)));
}

/**
 * 逐物种交代的状态（2026-10-31 负责人口径）。
 *
 * 判据是**集合比较**：识别到的物种集合 ⊆ 已交代物种集合，差一个就算失败。
 * 这不是新规则，是 v2.2 ② 与 ①-c「不许静默丢源」的合并推论——
 * 静默丢的可能是源，也可能是物种：「小麦、玉米的表达与变异都要」旧版只给
 * wheatomics 四个小麦工具，玉米既不在候选里、正文也没有任何一句交代它。
 */
export type SpeciesVerdictStatus =
  /** 有双命中候选：直接给源与工具 */
  | 'candidate'
  /** 有源覆盖该物种，但没有这一类工具 */
  | 'capability-gap'
  /** 有源覆盖该物种，但问题没识别出意图，给不出工具名 */
  | 'intent-unknown'
  /** 没有任何源按物种覆盖该物种 */
  | 'no-source'
  /** 问题点名了源，而该源不覆盖这个物种 */
  | 'named-miss'
  /** 题级不是查询（分析/计算），未作覆盖判定 */
  | 'out-of-scope';

export interface SpeciesVerdict {
  readonly species: string;
  readonly status: SpeciesVerdictStatus;
  /** 候选态：给出工具的源；缺口态：按物种覆盖该物种的源 */
  readonly sources: string[];
}

/**
 * 逐物种交代：识别到的**每个**物种都要有一条判定，不许凭空消失。
 *
 * 只在本地目录上算，不发上游请求；结果进 `raw.speciesVerdicts`，
 * 自测脚本按它做物种集合比较（不靠解析正文猜）。
 */
export function accountSpecies(
  found: Recognized,
  picked: readonly Scored[],
  enabledTools?: readonly string[],
): SpeciesVerdict[] {
  if (found.species.length === 0) return [];
  const enabled = enabledTools ? new Set(enabledTools) : undefined;
  /** 按物种覆盖该物种的源（不含"不限物种（按精确 ID）"——那不是覆盖证据）。 */
  const coveringSources = (species: string): string[] => {
    const ids = new Set<string>();
    for (const capability of TOOL_CAPABILITIES) {
      if (enabled && !enabled.has(capability.tool)) continue;
      const scope = capability.speciesScope.query ?? [];
      if (scope.some((sc) => sc !== '不限物种（按精确 ID）' && speciesSatisfies(species, sc))) ids.add(capability.sourceId);
    }
    return [...ids];
  };

  return found.species.map((species): SpeciesVerdict => {
    const covering = coveringSources(species);
    if (found.intents.length > 0) {
      const hits = picked.filter((hit) => {
        // 「不限物种（按精确 ID）」的工具不挑物种，但它确实按 ID 回答了这个物种；
        // 混有目录外物种时这类候选已在 selectCandidates 被挡下，放行不会造成凑数。
        if (SOURCE_SEMANTICS[hit.sourceId]?.policy === 'any-by-id') return true;
        const scope = hit.tool.speciesScope.query ?? [];
        if (scope.some((sc) => speciesSatisfies(species, sc))) return true;
        /**
         * 目标端也算"回答了这个物种"：「小麦和水稻之间的同源基因」里水稻是**目标**，
         * wheatomics 的跨物种同源工具把水稻列为 target——此时说"水稻没有同源类工具"
         * 是假话（它就在这个工具的物种范围里）。方向门 G4 已经保证目标端真的可达。
         */
        const target = hit.tool.speciesScope.target ?? [];
        return target.some((sc) => speciesSatisfies(species, sc));
      });
      if (hits.length > 0) {
        return { species, status: 'candidate', sources: [...new Set(hits.map((hit) => hit.sourceId))] };
      }
    }
    // 点名了源：只交代被点名的那几个源，不拿别的源替它作答（与 G3 点名源分支同口径）。
    if (found.sources.length > 0) {
      const namedCovering = covering.filter((id) => found.sources.includes(id));
      return namedCovering.length > 0
        ? { species, status: found.intents.length === 0 ? 'intent-unknown' : 'capability-gap', sources: namedCovering }
        : { species, status: 'named-miss', sources: [] };
    }
    if (found.intents.length === 0 && covering.length > 0) return { species, status: 'intent-unknown', sources: covering };
    if (covering.length > 0) return { species, status: 'capability-gap', sources: covering };
    return { species, status: 'no-source', sources: [] };
  });
}

/**
 * 「已接物种」清单：**从能力目录现算，不手写**。
 *
 * 手写名单会漏源——2026-10-30 那版写死了「小麦、水稻、玉米〔仅 ICG〕、草莓、GWH」，
 * 漏掉甘蔗（SCOD）、拟南芥与 ensemblplants 的四个物种，用户按它判断覆盖会判断错。
 * 短标签被更长标签包含时只留长的（`草莓及相关病原` 盖住 `草莓`），避免同一件事列三遍。
 */
function catalogSpeciesText(): string {
  // 「不限物种（按精确 ID）」是**策略串**，不是物种。混进物种清单会读成
  // "本服务覆盖了一个叫这个名字的物种"（检索评测 C24 的正文就出现过）。
  const all = TOOL_CAPABILITIES
    .flatMap((capability) => capability.speciesScope.query ?? [])
    .filter((label) => label !== '不限物种（按精确 ID）');
  const unique = [...new Set(all)];
  return unique
    .filter((label) => !unique.some((other) => other !== label && other.includes(label)))
    .join('、');
}

/**
 * 能力目录里该源登记了几个工具（2026-11-03「需订阅（…，目录登记 N 个工具）」用）。
 *
 * 未加载的源不在注册表里，真实工具数拿不到，所以只能数目录；**标注里写明"目录登记"**，
 * 不冒充真实工具数。反过来「目录必须覆盖全部业务工具」由自测断言钉住，
 * 否则 N 会静默变小、用户会觉得这个源不值得装。
 */
function catalogSourceCount(): number {
  return new Set(TOOL_CAPABILITIES.map((capability) => capability.sourceId)).size;
}

function catalogToolCount(sourceId: string): number {
  return TOOL_CAPABILITIES.filter((capability) => capability.sourceId === sourceId).length;
}

/**
 * 「当前启用的源按物种声明的范围」——**从注册表现算，不写死**。
 *
 * 只为 B 档文案用（用户给了物种、词表里没有时，得告诉他能查什么）。
 * 与 `catalogSpeciesText()` 的区别：这里按 `enabledTools` 求交，只报**本服务实际注册**的源；
 * 那边是全量目录，用来说明"目录里有什么"。
 */
function coveredSpeciesText(enabledTools?: readonly string[]): string {
  const enabled = enabledTools ? new Set(enabledTools) : undefined;
  const scopes = TOOL_CAPABILITIES
    .filter((capability) => !enabled || enabled.has(capability.tool))
    .flatMap((capability) => capability.speciesScope.query ?? [])
    .filter((scope) => scope !== '不限物种（按精确 ID）');
  const unique = [...new Set(scopes)];
  const labels = unique
    .filter((label) => !unique.some((other) => other !== label && other.includes(label)))
    .join('、');
  return labels || '（当前没有声明物种范围的源）';
}

/** 当前启用的源 id（按注册顺序），B 档文案里用来提示"可以点名源" */
function coveredSourceIds(enabledTools?: readonly string[]): string[] {
  const enabled = enabledTools ? new Set(enabledTools) : undefined;
  return [...new Set(TOOL_CAPABILITIES
    .filter((capability) => !enabled || enabled.has(capability.tool))
    .map((capability) => capability.sourceId))];
}

/** 有界的编辑距离（只用来判断"像不像拼错"，超过 2 一律当作不像）。 */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/**
 * 「疑似拼写」的近似别名查找——**只用于提示，绝不改变判定**。
 *
 * 用户给 `species_hint="Tritcum aestivum"`（少一个 i）时，本服务既认不出它，
 * 也不能因此说"没识别出物种 → 请补充 species_hint"（他已经给了）。正确说法是
 * 「未覆盖 + 最接近的已接写法是小麦（triticum aestivum）」，判定仍是"未覆盖"。
 */
export function nearestSpeciesAlias(hint: string): { species: string; alias: string } | undefined {
  const needle = hint.trim().toLowerCase();
  if (needle.length < 4) return undefined;
  let best: { species: string; alias: string; distance: number } | undefined;
  for (const [species, aliases] of Object.entries(SPECIES_ALIASES)) {
    for (const alias of aliases) {
      const target = alias.toLowerCase();
      if (target.length < 4) continue;
      const distance = editDistance(needle, target);
      if (distance <= 2 && (!best || distance < best.distance)) best = { species, alias, distance };
    }
  }
  return best === undefined ? undefined : { species: best.species, alias: best.alias };
}

export interface FindSourcesInput {
  readonly question: string;
  readonly speciesHint?: string;
  readonly intentHint?: string;
}

/**
 * 一次按需展开的结算结果（结构化，正文之外可核对）。
 *
 * `added` 是**本次真的装进会话**的业务工具名；`rejected` 是被会话硬上限挡下的候选。
 * 三个上限数字随结果一并返回，正文与验收都从这一份取，不在两处各写一遍。
 */
export interface ExpansionOutcome {
  readonly added: readonly string[];
  readonly alreadyLoaded: readonly string[];
  readonly rejected: readonly string[];
  readonly reason?: 'hard-limit' | 'unknown-tool';
  readonly perCallMax: number;
  readonly hardMax: number;
  readonly softMax: number;
  /** 结算后会话累计加载的业务工具数（不含元工具） */
  readonly totalLoadedBusiness: number;
  readonly softExceeded: boolean;
  readonly hardReached: boolean;
}

/** 检索结果只暴露纯数据，不碰注册表实例。 */
export interface ExpansionSession {
  /** 本会话当前已加载的业务工具名（不含元工具） */
  loadedTools(): readonly string[];
  /** 请求把候选业务工具装进本会话；实现方负责每次 top-N、累计上限与通知 */
  request(toolNames: readonly string[]): ExpansionOutcome;
}

export interface FindSourcesOutput {
  readonly text: string;
  readonly raw: {
    readonly recognized: Recognized;
    /**
     * 全部命中源（v2.2 口径）。
     *
     * `installed` 是 2026-11-03 新增：false = 该源不在本会话加载的源里，正文会标「需订阅」
     * 并给加装路径。消费方据此才能分清"现在能调"与"要装才能调"（验收第 3 条）。
     */
    readonly candidates: Array<{ sourceId: string; tools: string[]; installed: boolean }>;
    /**
     * 未加载的命中源（D7/T1，2026-11-03）：本服务已接入、但**本会话未加载**的源 id。
     * 它们不进 `candidates`、不计入「命中 X 源」；正文里单独成块并给加装路径。
     * 物种判不了（`speciesGap='not-given'`）时**必须为空**——T5 门：判不了覆盖就别推荐装源。
     */
    readonly unloadedSources?: string[];
    readonly gaps: Gap[];
    readonly clues: Clue[];
    readonly state: 'A' | 'B' | 'ok';
    /**
     * 逐物种交代（2026-10-31 负责人口径）：识别到的每个物种一条判定。
     * 自测按它做物种集合比较——判据读结构化字段，不去解析正文猜。
     */
    readonly speciesVerdicts: SpeciesVerdict[];
    /**
     * 题级硬排除命中的规则名（如「设计/生成引物」「绘制热图」）。
     *
     * 命中时：`state='B'`、`candidates=[]`、`recognized.intents=[]`——
     * **意图识别根本没跑**，所以下游任何"按意图映射到源"的逻辑都不会被误导。
     * 未命中时该字段不出现。
     */
    readonly computation?: string;
    /**
     * 物种提示的分档（2026-11-01）——验收时要能一眼分开 A/B 两档，不看文案猜：
     *   - `'not-given'`：没给物种（`species_hint` 空、问题里也没识别出）；
     *   - `'hint-unrecognized'`：**给了** `species_hint` 但词表里没有该写法（属未覆盖，不属未识别）。
     * 识别成功时不出现该字段。
     */
    readonly speciesGap?: 'not-given' | 'hint-unrecognized';
    /** B 档回显：用户原样给的 `species_hint`（便于验收核对没有被改写） */
    readonly hintEcho?: string;
    /**
     * 按需展开结算（只有按需展开会话才有）：本次装了什么、被什么挡下、会话累计多少。
     * 验收读这个字段，不解析正文猜；`state != 'ok'` 时不会有展开动作。
     */
    readonly expansion?: ExpansionOutcome;
    /**
     * 规则层的**候选集**（方案 ②）：按分句/步骤分组的候选 + 为什么入选。
     *
     * 它不是最终选择：默认路径只把 `selection.tools`（≤5 个）交给模型；
     * `selection.mode='fallback'` 时由宿主改用压缩全量声明。
     */
    readonly candidateSets?: CandidatePlan['steps'];
    readonly selection?: {
      /** candidates = 默认候选路径；fallback = 候选不足（空/意图未覆盖/缺前件/弱意图），交给全量；refused = 规则拒答 */
      readonly mode: 'candidates' | 'fallback' | 'refused';
      readonly fallback: boolean;
      readonly fallbackReasons: readonly string[];
      /** 候选集内部不确定（如首位同分）：仍走候选路径，由模型在少量候选里选。 */
      readonly uncertainReasons: readonly string[];
      /** 默认路径要暴露给模型的工具（≤5，本地重排后的全局前 5）；fallback/refused 时为空 */
      readonly tools: readonly string[];
      /**
       * 本地重排后的完整工具序（不分组）。消费方按需取前 3/前 5；
       * 与 `candidates` 的顺序一致（`candidates` 保留按源分组的 v2.2 契约）。
       */
      readonly ranked?: readonly string[];
      /**
       * top-3 选型卡：工具 + 一句为什么 + 何时该用别的 + P0 重叠对的成对消歧。
       * 只要有候选就输出（fallback 时是"规则排序的最佳猜测"，不是承诺）。
       */
      readonly cards?: readonly SelectionCard[];
      /** 跨源题（候选覆盖 ≥2 源且有链式线索）：top-3 已保证至少覆盖 2 个源。 */
      readonly crossSource?: boolean;
      readonly candidateCount: number;
      readonly stepCount: number;
      readonly missingSteps: number;
    };
    /** OCL 硬门命中的「本服务不提供的能力」；未命中时不出现。 */
    readonly outside?: { readonly tag: OutsideTag; readonly label: string };
  };
}

/** 候选入选理由：意图/物种/点名源/步骤角色，逐条可核对，不写“相关”这类空话。 */
function planCandidateOf(hit: Scored, found: Recognized): PlanCandidate {
  const reasons: string[] = [];
  const matched = matchedIntents(hit.tool, found.intents);
  if (matched.length > 0) {
    reasons.push(`意图命中：${matched.map((id) => INTENT_BY_ID.get(id)?.label ?? id).join('、')}`);
  }
  const scopes = hit.tool.speciesScope.query ?? [];
  const covered = found.species.filter((sp) => scopes.some((scope) => speciesSatisfies(sp, scope)));
  if (covered.length > 0) reasons.push(`物种覆盖：${covered.join('、')}`);
  if (found.sources.includes(hit.sourceId)) reasons.push(`点名源：${hit.sourceId}`);
  reasons.push(`步骤角色：${hit.tool.step.role}`);
  return {
    tool: hit.tool.tool,
    sourceId: hit.sourceId,
    role: hit.tool.step.role,
    intents: hit.tool.intents,
    reasons,
  };
}

/**
 * 兜底触发条件（**先于 dev 结果写死**，不按分数回头调）：
 *   - 全量兜底（改看压缩全量 B）：① 没有候选；② 问题里有具体意图，但没有候选覆盖；
 *     ③ 带指代/连接词的步骤应有所指却没有候选（缺前件）。
 *   - 候选集内部不确定（仍把**少量候选**交给模型，不看全量）：首两位同分。
 *     这正是方案 ② 的默认形态——规则排不出先后时由模型在候选里选，不是回退 53 个。
 */
function fallbackReasonsFor(
  installedPicked: readonly Scored[],
  found: Recognized,
  plan: CandidatePlan,
): { fallbackReasons: string[]; uncertainReasons: string[] } {
  const fallbackReasons: string[] = [];
  const uncertainReasons: string[] = [];
  if (installedPicked.length === 0) fallbackReasons.push('无候选');
  /**
   * 只看**题面显式**的意图：编号命名空间的隐含意图（`TraesCS…`→gene-detail）不是
   * 用户问的能力，它没被候选覆盖不该触发"意图未覆盖"的全量兜底——否则一条正常的
   * 「先找项目再查表达」会被判成 fallback（2026-11-25 回归）。
   */
  const specificWanted = found.explicitIntents.filter((id) => !WEAK_INTENTS.has(id));
  // 只靠 catalog 这类宽泛意图命中：候选有，但问题真正问的能力没被识别出来。
  if (installedPicked.length > 0 && found.explicitIntents.length > 0 && specificWanted.length === 0) {
    fallbackReasons.push('仅弱意图命中（catalog）');
  }
  if (specificWanted.length > 0) {
    const covered = new Set(installedPicked.flatMap((hit) => hit.tool.intents));
    const missing = specificWanted.filter((id) => !covered.has(id));
    if (missing.length > 0) {
      fallbackReasons.push(`意图未覆盖：${missing.map((id) => INTENT_BY_ID.get(id)?.label ?? id).join('、')}`);
    }
  }
  if (plan.steps.some((step) => step.anaphora && step.status === 'missing')) {
    fallbackReasons.push('缺前件：带指代/连接词的步骤没有候选');
  }
  if (installedPicked.length >= 2) {
    const [first, second] = installedPicked as [Scored, Scored];
    const sameScore = matchSpecificity(first.tool, found.intents) === matchSpecificity(second.tool, found.intents)
      && specificMatchCount(first.tool, found.intents) === specificMatchCount(second.tool, found.intents)
      && SOURCE_SEMANTICS[first.sourceId]!.semantics === SOURCE_SEMANTICS[second.sourceId]!.semantics;
    if (sameScore) uncertainReasons.push('首位同分');
  }
  return { fallbackReasons, uncertainReasons };
}

/**
 * 分句合并成步骤：只有显式连接词或指代才开新步。
 *
 * 不能按逗号一律拆步：`splitClauses` 为了物种绑定会按逗号切，但“先…，再…”之外的
 * 逗号往往只是补充说明；一律拆会让「缺步骤」兜底大量误触发（dev 上实测 23/60）。
 */
function mergePlanClauses(clauses: readonly Clause[]): Clause[] {
  const merged: Clause[] = [];
  for (const clause of clauses) {
    const startsStep = merged.length === 0 || clause.cue !== undefined || clause.anaphora;
    if (startsStep) {
      merged.push(clause);
      continue;
    }
    const last = merged[merged.length - 1]!;
    merged[merged.length - 1] = {
      species: [...new Set([...last.species, ...clause.species])],
      intents: [...new Set([...last.intents, ...clause.intents])],
      text: `${last.text}，${clause.text}`,
      ...(last.cue ? { cue: last.cue } : {}),
      anaphora: last.anaphora || clause.anaphora,
      namedSources: [...new Set([...last.namedSources, ...clause.namedSources])],
    };
  }
  return merged.length > 1 ? merged : [];
}

/** 核心逻辑，独立于 ToolDefinition，便于直接单测。 */
export function findSources(input: FindSourcesInput, context: {
  version: string;
  sourceCount: number;
  toolCount: number;
  /**
   * 当前注册表里**真实存在**的业务工具名。
   *
   * 只启用部分源时（`createRegistry({ enabled })`），能力目录仍是全局的；
   * 不传或不做求交，就会推荐一个根本不在本服务里的工具名，并承诺"现在就可调用"——
   * 这比不给推荐更糟（验收第 3 条：返回的工具名必须真的可调用）。
   */
  enabledTools?: readonly string[];
  /**
   * 按需展开会话：存在时，候选会按 score 顺序截取 top-N 装进本会话；
   * 不存在时保持切换前的静态语义（候选都已在会话注册表里）。
   */
  expansion?: ExpansionSession;
  now?: Date;
}): FindSourcesOutput {
  const question = input.question.trim();
  const speciesHintText = input.speciesHint?.trim() ?? '';
  const intentHintText = input.intentHint?.trim() ?? '';

  const echo = `question=${question}｜species_hint=${speciesHintText || '(无)'}｜intent_hint=${intentHintText || '(无)'}`;
  if (utf8Bytes(echo) > MAX_ECHO_BYTES) {
    throw new InvalidArgumentError(
      `本次检索入参回显 ${utf8Bytes(echo)} UTF-8 字节，超过 ${MAX_ECHO_BYTES} 字节上限；请缩短问题或提示词（尚未做任何检索）`,
    );
  }

  /**
   * 题级硬门 ①：分析/计算类任务不是查询——**必须在意图识别之前判**。
   *
   * 为什么在题级挡，而不是登记成某个工具的 hardExclude：
   * 「设计引物」「画热图」不是"某个源恰好不做"，而是**本服务整体不做**。
   * 登记到工具上就变成了"这个源不覆盖"，用户会以为换个源就能做。
   *
   * **GO/KEGG 富集不在此列**（2026-11-16 检索评测 C07）：`wheatomics_enrichment`
   * 是已注册的工具，上游 POST 代算超几何 + BH；把它判成"本服务不做分析"
   * 会与能力目录自相矛盾。它的问法由 `enrichment` 意图承接。
   *
   * 为什么必须**先于**意图识别：`设计引物` 里含 `引物`（内参基因意图的关键词），
   * 先识别意图就会得到 `reference-gene`，映射层据此导向内参基因源——
   * R1-13 与 S-B5 两条真实问法已经踩到。拒答之后 `recognized.intents` 也必须是空数组，
   * 否则错误意图留在结构化字段里，下游照样误路由（所以 `recognize(question, true)`）。
   */
  const computation = detectComputation(question);
  const found = recognize(question, computation !== undefined);
  const now = context.now ?? new Date();
  const tail = [
    '——',
    `源：plantomics-hub 本地目录｜hub_find_sources(${echo})｜无上游请求`,
    /**
     * T10（2026-11-03）：**两数并列**，不许只报本会话规模。
     * 旧写法只写"源 1/工具 4"，用户读成"这个服务只有 1 个源"，而下一行又说有源没加载——自己打自己。
     * 全库数按能力目录现算（目录源 id 去重 / 条目数），已加载数来自本会话 inject 的快照。
     */
    `目录快照：全库目录 ${catalogSourceCount()} 源/${TOOL_CAPABILITIES.length} 条能力登记｜`
      + `本会话已加载 ${context.sourceCount} 源/${context.toolCount} 工具｜服务版本 ${context.version}｜查询时刻 ${now.toISOString()}`,
  ].join('\n');

  if (computation) {
    const lines = [
      `不是数据查询：${summarize(question)}`,
      `- 判定：这条是「${computation}」，属于分析/计算任务，不是"把已有数据问出来"`,
      '- 本服务只做查询（把上游已有的记录取回来），不做分析与绘图，因此不提供任何工具',
      '- 说明：这是「本服务不支持该任务」，不是没有覆盖，也不是数据不存在',
      '- 这一类问题在意图识别**之前**就被拦下，不会按关键词（如"引物"）导向任何数据源',
      '- 可以先调查询工具拿到原始数据，再放到自己的分析流程里做这一步',
    ];
    return finish(lines.join('\n'), tail, {
      recognized: found,
      candidates: [],
      gaps: [],
      clues: [],
      state: 'B',
      // 题级就判成"不是查询"，没走到覆盖判定——如实记 out-of-scope，
      // 不假称"该物种没有覆盖"（那是另一个事实）。
      speciesVerdicts: accountSpecies(found, [], context.enabledTools)
        .map((verdict) => ({ ...verdict, status: 'out-of-scope' as const, sources: [] })),
      computation,
    });
  }

  // 合并显式 hint：hint 优先，question 兜底
  if (speciesHintText) {
    const extra = detectSpecies(normalize(speciesHintText)).map((hit) => hit.species);
    for (const sp of extra) if (!found.species.includes(sp)) found.species.push(sp);
  }
  if (intentHintText) {
    const extra = detectIntents(normalize(intentHintText));
    for (const id of extra) if (!found.intents.includes(id)) found.intents.push(id);
  }
  /**
   * 显式 hint 是用户给的权威信息，此时关掉分句绑定：
   * 分句推断本来就是"猜物种与意图的对应关系"，用户已经把答案给出来了，再猜只会添乱。
   *
   * OM-S2（2026-11-26）：但 hint **只做增益、不做减法**——关掉分句绑定后候选可能反而被
   * 压成 0（X015 实测：同题面 6 候选，带正确 species/intent hint 后 0 候选，因为
   * `chained=false` 触发"只保留显式能力"过滤）。所以先按现有路径选一次；若结果为空而
   * 同题面保留分句时非空，就回退到保留分句的候选集。hint 对 species/intents 的补充保持不变，
   * 只把"关分句绑定"降级为"可能压制候选"时才放弃。
   */
  const hintSupplied = speciesHintText !== '' || intentHintText !== '';
  const clausesBeforeHint = [...found.clauses];
  if (hintSupplied) found.clauses.length = 0;

  let selected = selectCandidates(found, context.enabledTools);
  if (hintSupplied && selected.picked.length === 0 && clausesBeforeHint.length > 0) {
    found.clauses.push(...clausesBeforeHint);
    const withClauses = selectCandidates(found, context.enabledTools);
    // 下游的 echo/plan 仍按"hint 关分句绑定"渲染，保持原有语义不变。
    found.clauses.length = 0;
    if (withClauses.picked.length > 0) selected = withClauses;
  }
  const { picked, gaps, clues } = selected;
  /**
   * 候选区（D7/R1，2026-11-03 A 方案）：**只放本会话加载的源**。
   *
   * 未加载的命中源不进候选区、不计入「命中 X 源」，而是单独成块
   * 「另外 N 个相关源未加载」并给加装路径——理由：未加载源的工具名若混进候选区，
   * 用户会以为现在就能调；而被整段丢弃又会隐藏能力。两个位置分工，同一个事实只说一次。
   */
  const installedPickedRaw = picked.filter((hit) => hit.installed);
  /**
   * 本地重排 + top-3 选型卡（2026-11-26）。
   *
   * 在**已召回候选**里按「意图-工具签名」重排：点名源 / 显式意图 / 编号与参数形状 /
   * 链上步骤位置 / 跨源桥接。不改候选集，不改工具描述，零 LLM。
   * 排序结果同时决定 `raw.candidates` 的工具顺序与源顺序——否则"给模型看的顺序"
   * 与"给模型看的选型卡"会各说一套。
   */
  const ranking = rankSelection(
    installedPickedRaw.map((hit, order) => ({
      tool: hit.tool.tool,
      sourceId: hit.sourceId,
      intents: hit.tool.intents,
      role: hit.tool.step.role,
      consumes: hit.tool.step.consumes ?? [],
      produces: hit.tool.step.produces ?? [],
      order,
    })),
    {
      question,
      normalized: found.normalized,
      explicitIntents: found.explicitIntents,
      intents: found.intents,
      species: found.species,
      namedSources: found.sources,
      identifierKeyed: found.identifierKeyed,
      clauses: found.clauses.map((clause) => ({
        text: clause.text,
        intents: clause.intents,
        species: clause.species,
        namedSources: clause.namedSources,
      })),
    },
  );
  const rankIndex = new Map(ranking.ranked.map((tool, index) => [tool, index]));
  const installedPicked = [...installedPickedRaw].sort((a, b) =>
    (rankIndex.get(a.tool.tool) ?? Number.MAX_SAFE_INTEGER)
    - (rankIndex.get(b.tool.tool) ?? Number.MAX_SAFE_INTEGER));
  const unloadedGroups = groupBySource(picked.filter((hit) => !hit.installed));
  const grouped = groupBySource(installedPicked);
  /** T5 门：物种判不了（not-given）时不得推荐装源，否则又是"物种没认出来就凑几个源" */
  const showUnloaded = found.species.length > 0 || found.sources.length > 0;
  const unloadedSources = showUnloaded ? unloadedGroups.map((group) => group.sourceId) : [];
  const unloadedBlock = (): string[] => {
    if (unloadedSources.length === 0) return [];
    const lines = [`另外 ${unloadedSources.length} 个相关源未加载（本服务已接入，本会话未加载；不可直接调用）：`];
    for (const group of unloadedGroups) {
      lines.push(`- ${group.sourceId}：目录登记 ${catalogToolCount(group.sourceId)} 个工具`
        + `｜加装：需服务端启用该源（当前仅支持服务端配置），启用后重开会话`);
    }
    return lines;
  };
  /** 逐物种交代只认已加载的候选，否则会写成"命中：某物种→未加载源" */
  const verdicts = accountSpecies(found, installedPicked, context.enabledTools);

  /**
   * 方案 ②：规则层产出**候选集**（按分句/步骤分组 + 入选理由），不在这里做最终选择。
   *
   * 单分句时 `found.clauses` 为空，候选集退化成“一个步骤装全部候选”，
   * 与旧行为一致；多分句时按用户写下的分句顺序分组，不把普通单步题拆碎。
   */
  const plan = buildCandidateSets(
    question,
    mergePlanClauses(found.clauses).map((clause, index) => ({
      index,
      text: clause.text,
      ...(clause.cue ? { cue: clause.cue } : {}),
      species: clause.species,
      intents: clause.intents,
      namedSources: clause.namedSources,
      anaphora: clause.anaphora,
    })),
    installedPicked.map((hit) => planCandidateOf(hit, found)),
  );

  /**
   * OCL 硬门：候选非空、但问题要的是「本服务整体不提供的能力」时拒答。
   *
   * 只在有候选时启用：候选本来就为空时，旧的“空候选=拒答”已经给出更精确的原因
   * （未覆盖物种 / 缺能力 / 明确不做），OCL 再插一句只会盖掉那些原因，属重复且更差。
   * `declared` 当前为空集：第一阶段没有任何工具声明 outside 能力；将来真支持时
   * 加进声明即可放行，不靠改这里的分支。
   */
  const outsideHits = installedPicked.length > 0
    ? detectOutside(question, found.normalized)
    : [];
  if (outsideHits.length > 0) {
    const first = outsideHits[0]!;
    const labels = outsideHits.map((hit) => `「${hit.label}」`).join('、');
    const alternatives = [...new Set(outsideHits.flatMap((hit) => hit.alternatives ?? []))].slice(0, 2);
    const sample = installedPicked.slice(0, 5).map((hit) => hit.tool.tool).join('、');
    const lines = [
      `不提供这类能力：${summarize(question)}`,
      `- 判定：问题要的是 ${labels}，本服务没有能提供该能力的工具（OCL 硬门）`,
      `- 现有候选（${sample}）只是命中了问题里的对象词，不代表具备该能力`,
      ...(alternatives.length > 0 ? [`- 可以换成：${alternatives.join('；')}`] : []),
      '- 说明：这是「本服务不支持该能力」，不是「该数据不存在」',
    ];
    return finish(lines.join('\n'), tail, {
      recognized: found,
      candidates: [],
      gaps,
      clues,
      state: 'B',
      speciesVerdicts: verdicts,
      candidateSets: plan.steps,
      selection: {
        mode: 'refused',
        fallback: false,
        fallbackReasons: [],
        uncertainReasons: [],
        tools: [],
        candidateCount: plan.flat.length,
        stepCount: plan.steps.length,
        missingSteps: plan.missingSteps,
      },
      outside: { tag: first.id, label: first.label },
    });
  }

  const { fallbackReasons, uncertainReasons } = fallbackReasonsFor(installedPicked, found, plan);
  const fallback = fallbackReasons.length > 0;
  const selection = {
    mode: fallback ? 'fallback' as const : 'candidates' as const,
    fallback,
    fallbackReasons,
    uncertainReasons,
    /**
     * 默认路径交给模型的工具：本地重排后的**全局**前 5。
     *
     * 旧实现按步骤轮转（保证每步都有），但它把同一源的强相关工具压到后面；
     * 重排已按步骤顺序做主键，链的每一步天然在前，不需要再轮转。
     * fallback（规则判不了）时保持旧契约：不替模型选，交给全量目录。
     */
    tools: fallback ? [] : ranking.tools,
    /**
     * top-3 选型卡：**只要有候选就给**（fallback 也照给，作为"规则排序的最佳猜测"）。
     * 这是本单的核心交付：选型从 agent 的负担变成检索输出。
     */
    cards: ranking.cards,
    ranked: ranking.ranked,
    crossSource: ranking.crossSource,
    candidateCount: plan.flat.length,
    stepCount: plan.steps.length,
    missingSteps: plan.missingSteps,
  };

  /**
   * 按需展开结算：**只有真有候选时**才动会话注册表。
   *
   * 顺序刻意与渲染分开：先把「装了什么」定下来，渲染层只读结果，
   * 于是正文里的「已展开/未展开」与 `raw.expansion` 不可能各说一套。
   * 候选顺序 = `grouped` 的顺序（贴合度 > 命中具体意图数 > 语义等级 > 注册顺序），
   * 每次最多 `perCallMax` 个由会话实现截断，检索层不重复实现上限。
   */
  const expansion = context.expansion;
  let expansionOutcome: ExpansionOutcome | undefined;
  let loadedBusiness: ReadonlySet<string> | undefined;
  if (expansion && grouped.length > 0) {
    // 把**全部**候选按优先级交给会话，由它区分"已加载/本次新增/被上限挡下"；
    // 这里先过滤已加载会让「重复 find」在正文里变成"什么都没发生"，掩盖了幂等事实。
    const ordered: string[] = [];
    for (const group of grouped) {
      for (const tool of group.tools) {
        if (!ordered.includes(tool)) ordered.push(tool);
      }
    }
    expansionOutcome = expansion.request(ordered);
    loadedBusiness = new Set(expansion.loadedTools());
  }
  /** 静态模式（无 expansion）下候选本来就在注册表里，一律视为已加载。 */
  const isLoaded = (name: string): boolean => (loadedBusiness ? loadedBusiness.has(name) : true);
  const expansionLines = (): string[] => {
    if (!expansionOutcome) return [];
    const outcome = expansionOutcome;
    const addedText = outcome.added.length > 0 ? `（${outcome.added.join('、')}）` : '';
    const lines = [
      `展开：本次新增 ${outcome.added.length} 个业务工具${addedText}；本会话已加载业务工具 ${outcome.totalLoadedBusiness} 个`
        + `（每次 ≤ ${outcome.perCallMax}；会话累计硬上限 ${outcome.hardMax} / 软建议 ${outcome.softMax}）`,
    ];
    if (outcome.reason === 'hard-limit') {
      lines.push(`- 已达会话硬上限 ${outcome.hardMax}：本次未新增工具。退路：新会话 / 显式订阅（x-plantomics-sources 或 PLANTOMICS_SOURCES）/ 缩小问题范围`);
    }
    if (outcome.reason === 'unknown-tool') {
      lines.push(`- 候选里有不在目录中的工具名：${outcome.rejected.join('、')}（未展开）`);
    }
    if (outcome.softExceeded) {
      lines.push(`- 注意：已加载 ${outcome.totalLoadedBusiness} 个业务工具，超过软建议 ${outcome.softMax}；上下文会明显变贵，建议新会话或缩小问题`);
    }
    return lines;
  };

  const speciesText = found.species.length ? found.species.join('、') : '未识别出物种';
  const intentText = found.intents.length
    ? found.intents.map((id) => INTENT_BY_ID.get(id)?.label ?? id).join('、')
    : '未识别出意图';

  /**
   * 物种提示的两档（2026-11-01 负责人裁定，转来的真实缺陷）：
   *
   * - **A 档「没给物种」**：`species_hint` 为空、问题里也没识别出物种
   *   → 老文案（"未识别出物种…请补充 species_hint"）**原样保留**。
   * - **B 档「给了但词表里没有」**：`species_hint` 非空、`detectSpecies` 认不出
   *   → 必须换文案。原来的实现把这两档并成一档，于是用户给出 `species_hint="棉花"`
   *   却被告知"请补充 species_hint"——让他补一个已经给了的参数，既没用又像在推责任。
   *
   * B 档的四条硬要求：① 原文回显 hint；② 已接物种范围**从注册表现算**；
   * ③ 明说"本服务未覆盖，不是数据不存在"，且**不许**再让用户补 species_hint；
   * ④ 疑似拼写时提示学名/源 id，但**不得**因此把「未覆盖」改判成「未识别」。
   *
   * **不把「棉花」加进 `SPECIES_ALIASES`**：本服务没有任何棉花源，加进词表等于把
   * "未覆盖"伪装成"已识别但无候选"，那是另一种欺骗。
   */
  const hintGiven = speciesHintText !== '';
  const hintRecognized = hintGiven && detectSpecies(normalize(speciesHintText)).length > 0;
  if (found.species.length === 0 && hintGiven && !hintRecognized) {
    const near = nearestSpeciesAlias(speciesHintText);
    const lines = [
      `未覆盖你给的物种：${speciesHintText}`,
      `- 你给的 species_hint：${speciesHintText}（本服务的物种词表里没有这个写法，也没有已接源声明覆盖它）`,
      `- 已接物种范围（从注册表现算）：${coveredSpeciesText(context.enabledTools)}`,
      `- 已接源：${coveredSourceIds(context.enabledTools).join('、')}`,
      '- 说明：这属于「本服务未覆盖」，不是「该数据不存在」；上游数据库可能存在，只是未接入',
    ];
    if (near) {
      lines.push(`- 疑似拼写：最接近的已接写法是「${near.species}」（${near.alias}）；若你要问的是它，请按该写法重试——但这仍然不改判：本条是「未覆盖」，不是「未识别」`);
    }
    lines.push('- 下一步：要查它需要接入对应源（docs/新增一个源.md）；也可以在问题里点名源 id（如 wheatomics）只查该源');
    return finish(lines.join('\n'), tail, {
      recognized: found,
      candidates: [],
      gaps: [],
      clues: [],
      state: 'B',
      speciesVerdicts: [],
      unloadedSources: [],
      speciesGap: 'hint-unrecognized',
      hintEcho: speciesHintText,
    });
  }

  /**
   * 题级硬门 ②：物种未识别时**不许回落全库**。
   *
   * 这是 2026-10-30 R1 负向评测暴露出来的真实缺陷：问「大豆里调控种子油分的基因有哪些」，
   * 物种没识别出来，于是按意图（"有哪些"→目录/发现）匹配，把 5 个源全算成命中——
   * 用户问的是大豆，系统回的是小麦、水稻、甘蔗、玉米、草莓的工具。
   *
   * 判据：本服务靠"工具声明的物种范围"判断覆盖；物种未知就判不了覆盖，
   * 判不了就不给候选。**宁可少答，也不拿不相干的源凑数。**
   *
   * 例外：问题按精确标识符为键（如 Pfam 号 `PF00319`），且目录里确有 `any-by-id` 源
   * 声明了对应能力——这类源不依赖物种，物种门对它们不是判据（检索评测 C11）。
   * 此时只放行 `any-by-id` 源，候选筛选仍由 `selectCandidates` 收紧。
   */
  const identifierKeyedNoSpecies = found.species.length === 0
    && found.identifierKeyed
    && TOOL_CAPABILITIES.some((capability) =>
      SOURCE_SEMANTICS[capability.sourceId]?.policy === 'any-by-id'
      && capability.intents.some((id) => found.intents.includes(id)));
  /**
   * 点名源 + 编号键：物种判不出来也可以作答。判据是"编号属于该源自己的命名空间"
   * （`PF00319`→InterPro、`PWY-6554`→PlantCyc、`R-OSA-…`→Plant Reactome），不是"用户点名了
   * 就凑一个源"——所以仍要求 `isIdentifierKeyed`，且只在 `selectCandidates` 里放行被点名的源。
   */
  const namedIdentifierQuery = found.sources.length > 0 && found.identifierKeyed;
  const dynamicDiscovery = found.intents.includes('singlecell')
    || (found.sources.includes('plantomicsdb') && found.intents.includes('catalog'));
  if (!found.species.length && found.intents.length && !identifierKeyedNoSpecies && !namedIdentifierQuery && !dynamicDiscovery) {
    const lines = [
      `未识别出物种：${summarize(question)}`,
      `- 已识别意图：${intentText}；但没有识别出物种`,
      '- 本服务按物种判定"这个工具覆不覆盖你问的东西"；物种未知时判定不了，因此不列任何候选',
      '- 为什么不按意图凑一个：物种未知时，弱的意图词（如"有哪些"）会把全库工具都算成命中，'
        + '那不是命中，是拿不相干的源凑数',
      '- 请补充物种（species_hint），或换更具体的问法（例：「小麦 春化 已知基因」）',
      '- 说明：这是「检索无法判定覆盖」，既不是「本服务未覆盖该物种」，也不是数据不存在',
    ];
    return finish(lines.join('\n'), tail, {
      recognized: found, candidates: [], gaps: [], clues: [], state: 'B', speciesVerdicts: verdicts,
      unloadedSources: [],
      // A 档：确实没给物种（hint 为空且题面也没识别出）——文案保留，字段标明分档
      speciesGap: 'not-given',
    });
  }

  // 状态 A：物种与意图都没识别出
  if (found.species.length === 0 && found.intents.length === 0) {
    const body = [
      `没有识别出物种与意图：${summarize(question)}。本服务目录（${context.sourceCount} 源 / ${context.toolCount} 工具）无法判断该问什么。`,
      '- 请补充：物种（species_hint）或意图（intent_hint），或换更具体的问法（例：「小麦 春化 已知基因」）',
      '- 说明：这是「检索无法识别输入」，既不是没有覆盖，也不是数据不存在。',
    ].join('\n');
    return finish(body, tail, {
      recognized: found, candidates: [], gaps, clues, state: 'A', speciesVerdicts: verdicts,
      unloadedSources: [],
      speciesGap: 'not-given',
    });
  }

  // 状态 B：有识别但没有可执行候选
  if (grouped.length === 0) {
    const lines = [`没有覆盖：${summarize(question)}`];
    /** 是否已经解释过"点名来源缺这类工具"——决定"下一步"该给哪个动作 */
    let namedIntentGap = false;
    // "没有源"只在**确实没有任何源覆盖这些物种**时才写；否则写了就是自相矛盾
    const knownSpecies = found.species.filter((sp) => speciesKnownInCatalog(sp));
    const unknownSpecies = found.species.filter((sp) => !speciesKnownInCatalog(sp));
    /** 「有源覆盖该物种、但没有这类工具」的线索，与"不覆盖物种"分开渲染 */
    const capabilityClues = clues.filter((clue) => clue.kind === 'no-capability');
    const otherClues = clues.filter((clue) => clue.kind !== 'no-capability');

    /**
     * 方向类缺口：这些**不是"缺能力"**，而是"该能力的方向/目标端与问题不一致"。
     *
     * 反例（R1b 的 E2）：旧文案写「……这一问——是**能力或方向**缺口」，
     * 两件事并列等于什么都没说：读者没法判断是"这个源没这个能力"还是"能力有、方向不对"，
     * 而两者动作完全不同（前者换源/接源，后者换目标物种或换工具）。
     *
     * 这里**不改写**缺口原文：`方向相反：…查询主体是 X`、`目标物种不覆盖：…目标端只有 A/B，不含 C`
     * 这两句是既有审查认可的措辞，且各自带齐了方向与目标端物种；
     * 判定行只负责去掉那个含糊并列，把读者指到缺口行，不另造一套说法（另造必然与原文打架）。
     */
    const DIRECTION_GAP = /目标物种不覆盖|方向相反|方向未定/;
    const hasDirectionGap = gaps.some((gap) => DIRECTION_GAP.test(gap.reason));
    const directionSuffix = hasDirectionGap
      ? '——方向/目标端不匹配（见下方缺口行：该能力只覆盖部分物种或方向相反），不是能力缺失'
      : '——这是能力缺口';

    /**
     * 判定行：一次说清"为什么没有候选"，并且**区分两种完全不同的事实**。
     *
     * 不区分就是 2026-10-30 自测抓到的实质缺陷：「拟南芥的基因注释」被写成
     * "拟南芥不在 wheatomics、ic4r 的覆盖范围内"——读者会以为整个服务都没接拟南芥，
     * 而事实是 ensemblplants 接了拟南芥，只是没有注释类工具。
     * 前者该走"换源/换问法"，后者该走"源接入流程"，动作完全不同。
     */
    if (found.sources.length > 0) {
      const namedNoSpecies = gaps.some((gap) => gap.reason.startsWith('点名来源未覆盖物种：'));
      lines.push(namedNoSpecies
        ? `- 判定：问题点名了 ${found.sources.join('、')}，该源不覆盖 ${found.species.join('、')}；这是"这个源不行"，不是"全库都没有"`
        : `- 判定：问题点名了 ${found.sources.join('、')}，该源没有能作答本次提问的工具`);
    } else if (unknownSpecies.length > 0) {
      lines.push(`- 判定：${unknownSpecies.join('、')} 没有任何源覆盖（不在本服务目录）`);
    } else if (knownSpecies.length > 0 && capabilityClues.length > 0) {
      const coveringIds = [...new Set(capabilityClues.map((clue) => clue.sourceId))];
      // 只把"承诺/实测"源写进「有源覆盖」；示例非承诺源单独成句（见 coverPhrase）。
      const covering = coverPhrase(coveringIds);
      // 有具体意图时只说具体意图：把"目录/发现"也写成"没有覆盖"会诬告（C20 只缺变异能力，
      // 目录能力其实有）。没有具体意图（只问"有哪些"）时才退回全量标签。
      const gapIntentLabels = found.intents.filter((id) => !WEAK_INTENTS.has(id));
      const labels = (gapIntentLabels.length > 0 ? gapIntentLabels : found.intents)
        .map((id) => INTENT_BY_ID.get(id)?.label ?? id).join('、') || '该';
      /**
       * 多物种时不能说"没有覆盖 小麦、玉米 的同源类工具"——同源能力在 wheatomics 里是有的，
       * 只是它的 target 不含玉米（「小麦同源基因对应玉米」）。单物种那句话逐字保留，
       * 多物种改成"没有源能同时满足这些物种与该意图"，这是唯一对所有物种都成立的说法。
       */
      /**
       * 判定行：**一句合成**，不许"先写错再更正"（2026-11-03 检索负责人）。
       * 反例：先说"没有覆盖 小麦 的「表达」类工具"，紧接着又说"wheatomics 它有这个能力"——
       * 两句同屏就是自相矛盾。已接入但未加载的源必须与"已加载却没这类工具"的源在同一句里分开写。
       */
      const unloadedDesc = unloadedSources
        .map((id) => `${id}——本会话未加载，它有「${labels}」工具`).join('、');
      lines.push(unloadedSources.length > 0
        ? `- 判定：${knownSpecies.join('、')} 有源覆盖（${unloadedDesc}）；`
          + `${coveringIds.join('、')} 已加载但没有「${labels}」类工具——不是物种没人接`
        : (knownSpecies.length > 1
          ? `- 判定：${knownSpecies.join('、')} 各${covering}，但没有源能同时答「${labels}」这一问${directionSuffix}，也不是物种没人接`
          : `- 判定：${knownSpecies.join('、')} ${covering}，但没有覆盖 ${knownSpecies.join('、')} 的「${labels}」类工具${directionSuffix}，不是物种没人接`));
    }
    if (unknownSpecies.length > 0) {
      lines.push(`- 没有源：${unknownSpecies.join('、')}不在本服务目录（已接：${catalogSpeciesText()}）`);
    }
    // 物种在册、意图也没识别出来：只在点名源没把话说清时才补这一行，避免和"判定"重复打架
    if (knownSpecies.length > 0 && found.intents.length === 0 && found.sources.length === 0) {
      lines.push(`- 物种在目录（${knownSpecies.join('、')}），但没能识别出可用意图`);
    }
    if (found.intents.length > 0) {
      // 只有"目录里**根本**没有这类工具"才说没有工具。
      // 有工具但被边界/物种门挡下时，说"没有工具"是假话——由下方缺口逐条解释。
      const missing = found.intents.filter(
        (id) => !TOOL_CAPABILITIES.some((capability) => capability.intents.includes(id)),
      );
      if (missing.length > 0) {
        const labels = missing.map((id) => INTENT_BY_ID.get(id)?.label ?? id).join('、');
        lines.push(`- 目录里没有「${labels}」这类工具（不是某个源没有，而是整个目录都没有）`);
      }

      /**
       * 点名了源、物种也在该源范围内，但这个源**没有该意图的工具**。
       *
       * 必须单独说：此时不是"没有覆盖"（物种是覆盖的），只是这个源没有这类功能。
       * 不说的话，用户看到"没有覆盖"会以为数据不存在，而实际上换个源就能查。
       * 这里**不给工具名**——用户点名了来源，替他换一个源作答是答非所问；
       * 只告诉他去掉来源名再问一次即可。
       */
      if (found.sources.length > 0) {
        for (const id of found.sources) {
          const caps = TOOL_CAPABILITIES.filter((capability) => capability.sourceId === id);
          if (caps.length === 0) continue;
          if (caps.some((capability) => capability.intents.some((want) => found.intents.includes(want)))) continue;
          const wantedLabels = found.intents.map((i) => INTENT_BY_ID.get(i)?.label ?? i).join('、');
          const available = [...new Set(caps.flatMap((capability) => [...capability.intents]))]
            .map((i) => INTENT_BY_ID.get(i)?.label ?? i).join('、');
          /**
           * 必须把**物种**写进这一行（2026-10-31）。
           *
           * 只写"点名来源 gramene 没有「变异」类工具"时，读者得不到"那 gramene 到底覆盖不覆盖水稻"，
           * 逐物种交代的判据也无从核对（该行既不点名物种、也就没法证明水稻被交代过）。
           * 只列**该源真的按物种覆盖**的那几个，不能把源不覆盖的物种也塞进来。
           */
          const coveredHere = found.species.filter((sp) => caps.some((capability) =>
            (capability.speciesScope.query ?? []).some((sc) => sc !== '不限物种（按精确 ID）' && speciesSatisfies(sp, sc))));
          lines.push(coveredHere.length > 0
            ? `- 点名来源 ${id} 覆盖 ${coveredHere.join('、')}，但没有「${wantedLabels}」类工具（它有：${available}）`
            : `- 点名来源 ${id} 没有「${wantedLabels}」类工具（它有：${available}）`);
          namedIntentGap = true;
        }
        lines.push('- 若不限来源：去掉问题里的来源名再问一次，本服务其他源可能有这类工具');
      }
    }
    /**
     * 零命中的三态（D7）：① 库里真没有 → 原文案；② 库里已接入但本会话未加载 → 必须说清两件事
     * 「已接入」+「本会话未加载」（只说前者像能直接调，只说后者像要重装）；
     * ③ 源在、能力不在 → 上方的能力缺口。
     * 旧文案在 ② 情形下写"只是未接入"是**假话**，用户会去等一个永远不会发生的接入。
     */
    lines.push(unloadedSources.length > 0
      ? '- 说明：命中的源本服务已接入，但本会话未加载（见下方「未加载」块）；这不是「该数据不存在」，也不是「本服务没接」'
      : '- 说明：这是「本服务未覆盖」，不是「该数据不存在」；上游数据库可能存在，只是未接入');
    lines.push(...unloadedBlock());
    if (gaps.length > 0 || clues.length > 0) {
      lines.push('接近但不覆盖（非可执行候选，不附默认动作）：');
      // 同一物种被多个源"不覆盖"时合并成一行。原来会连列三条
      // "wheatomics/strawberry/ic4r 不覆盖油菜"，信息重复且稀释真正的重点。
      const uncovered = new Map<string, string[]>();
      const others: Gap[] = [];
      for (const gap of gaps) {
        const prefix = '不覆盖物种：';
        if (gap.reason.startsWith(prefix)) {
          const key = gap.reason.slice(prefix.length);
          uncovered.set(key, [...(uncovered.get(key) ?? []), gap.sourceId]);
        } else {
          others.push(gap);
        }
      }
      for (const [speciesName, sources] of uncovered) {
        lines.push(`- 缺口：${speciesName} 不在 ${[...new Set(sources)].join('、')} 的覆盖范围内`);
      }
      // 不截断：条数由目录规模决定，最多等于源数；截断过一次就把真正覆盖拟南芥的
      // ensemblplants 藏掉了，拒答因此读成"拟南芥没人接"（2026-10-30 自测 A4）。
      for (const gap of others) lines.push(`- 缺口：${gap.sourceId}：${gap.reason}`);
      for (const clue of otherClues) lines.push(`- 线索（未验证）：${clue.sourceId}：${clue.reason}`);
      // 「有源覆盖但没有这类工具」单独一类：它和"不覆盖物种"不是一回事
      // 「有覆盖但没能力」只适用于承诺/实测源；example-only 源要说"示例源无此能力"，
      // 否则同一句里后半段写"非承诺覆盖"、前缀却断言"有覆盖"，名与内容打架（2026-10-31 负责人定的）。
      for (const clue of capabilityClues) {
        const prefix = SOURCE_SEMANTICS[clue.sourceId]?.semantics === '示例非承诺' ? '示例源无此能力' : '有覆盖但没能力';
        lines.push(`- ${prefix}：${clue.sourceId}：${clue.reason}`);
      }
    }
    lines.push(unloadedSources.length > 0
      // 已接入但未加载：走"加载后重问"，不是"去接源"
      ? `下一步：按上方「未加载」块把 ${unloadedSources.join('、')} 加载进本会话后重问；这不是缺源，不要用别的物种或别的意图的工具代替作答。`
      : hasDirectionGap
      // 方向不匹配时，"走源接入流程"是错的下一步：能力是接进来的，只是方向/目标端不符。
      ? '下一步：按下方缺口行换目标物种或换工具再问（能力是接进来的，不是缺源）。不要用别的物种或别的意图的工具代替作答。'
      : namedIntentGap
        // 此时"需要覆盖请走源接入流程"是错的动作：物种是覆盖的，只是这个源没有这类工具
        ? '下一步：先去掉问题里的来源名再问一次；确认所有源都没有覆盖时再走源接入流程（docs/新增一个源.md）。不要用其他物种或别的意图的工具代替作答。'
        : capabilityClues.length > 0 && found.sources.length === 0 && unknownSpecies.length === 0
          // 物种接得住、只是缺这类能力：走源接入流程才是对的下一步
          ? '下一步：同一物种的其它能力可以直接问；需要这类能力请走源接入流程（docs/新增一个源.md）。不要用别的物种或别的意图的工具代替作答。'
          : '下一步：需要覆盖请走源接入流程（docs/新增一个源.md）；不要用其他物种或别的意图的工具代替作答。');
    return finish(lines.join('\n'), tail, {
      recognized: found, candidates: [], gaps, clues, state: 'B', speciesVerdicts: verdicts,
      // D7 ② 档：命中源本服务已接入、本会话未加载——必须让它进 raw，断言查字段不查文案
      unloadedSources,
    });
  }

  /**
   * 「仅物种命中」按 v2.2 ② 归入**命中不足**（负责人 2026-10-30 裁定）。
   *
   * 判据是硬的：命中 = 物种覆盖 ∧ 意图能力双命中（AGENTS §10.2①）。
   * 只识别出物种、没识别出能力时，给工具名等于让模型去猜该调哪个，
   * 既不是候选（没有意图依据），也不是"没有源"（物种确实有源接得住）。
   * 因此走拒答路径：说「没有覆盖」+ 判定为能力缺口 + 点名覆盖该物种的源及它们能做什么。
   *
   * 反例（R1 的 B07「拟南芥叶片的单细胞转录组数据」）：旧实现返回
   * 「命中 1 源（仅物种命中，意图未识别）」+ 3 个可用意图，落在 v2.2 标准之外。
   */
  if (found.intents.length === 0) {
    const covering = grouped;
    const coveringIds = covering.map((group) => group.sourceId);
    const coveringPhrase = coverPhrase(coveringIds);
    const buildBody = (keep: number): string[] => {
      const shownGroups = covering.slice(0, keep);
      const lines = [
        `没有覆盖：${summarize(question)}`,
        `- 判定：${found.species.join('、')} ${coveringPhrase}，但没有识别出你要查的能力——这是能力缺口，不是物种没人接`,
        '- 为什么不算命中：命中要求「物种覆盖 ∧ 意图能力」同时成立（AGENTS §10.2①）；只命中物种时给工具名，等于让你去猜该调哪个',
      ];
      if (keep < covering.length) {
        lines.push(`另有 ${covering.length - keep} 个命中源未展示（受输出预算所限，不是没命中）`);
      }
      lines.push('接近但不覆盖（非可执行候选，不附默认动作）：');
      for (const group of shownGroups) {
        // 同一条口径：example-only 源不许用「覆盖 X」的说法，只能说"已验示例为 X"。
        const exampleOnly = group.semantics === '示例非承诺';
        const scopeText = exampleOnly
          ? `已验示例为 ${group.speciesLabels.join('、') || '未标注'}（非承诺覆盖）`
          : `覆盖 ${group.speciesLabels.join('、') || '不限'}`;
        lines.push(`- ${exampleOnly ? '示例源无此能力' : '有覆盖但缺能力'}：${group.sourceId}｜${group.semantics}：${scopeText}，它能做的是 ${group.allIntents.join('、') || '（目录未标注）'}`);
      }
      lines.push('- 说明：这是「本服务未覆盖」，不是「该数据不存在」；上游数据库可能存在，只是未接入');
      lines.push('下一步：请明确意图（如 表达/变异/同源/序列/注释）后我再给出精确工具；也可用 species_hint/intent_hint 显式指定。');
      return lines;
    };
    const speciesBudget = bodyBudgetFor(tail);
    let speciesKeep = covering.length;
    let speciesLines = buildBody(speciesKeep);
    while (utf8Bytes(speciesLines.join('\n')) > speciesBudget && speciesKeep > 1) {
      speciesKeep -= 1;
      speciesLines = buildBody(speciesKeep);
    }
    return finish(speciesLines.join('\n'), tail, {
      recognized: found, candidates: [], gaps, clues, state: 'B', speciesVerdicts: verdicts,
    });
  }

  const header = `命中 ${grouped.length} 源 / ${picked.length} 工具（全部命中源；排序：贴合度 > 命中具体意图数 > 语义等级 > 注册顺序）`;

  /**
   * 有候选时**不列**"接近但不覆盖"节（那些条目只会稀释候选），
   * 但**必须**说明"你问的意图没有覆盖"——否则模型会把同物种的其它能力
   * 当成答案。反例（2026-10-30 自测）：问「水稻的内参基因有哪些」，
   * 命中 `ic4r_gene_list`，却没说"内参基因能力只有 icg 且只实测玉米"；
   * 问「玉米的基因组变异位点」，命中 gwh 的按 ID 查组装，也没说变异没覆盖玉米。
   */
  const pickedIntents = new Set(picked.flatMap((hit) => hit.tool.intents));
  const uncoveredIntentLines: string[] = [];
  const uncoveredIntents = found.intents.filter((want) => !pickedIntents.has(want));
  // 最多逐条展开 2 个；**剩下几个必须明说**，不做静默截断。
  // 这条与 `slice(0, 5)`、`slice(0, 3)` 是同一类毛病：少列可以，但少列却装作列全了不行。
  for (const id of uncoveredIntents.slice(0, 2)) {
    const caps = TOOL_CAPABILITIES.filter((capability) => capability.intents.includes(id));
    if (caps.length === 0) continue;
    const scopes = [...new Set(caps.flatMap((capability) => capability.speciesScope.query ?? []))];
    const label = INTENT_BY_ID.get(id)?.label ?? id;
    const scopeText = scopes.length > 0 ? scopes.join('/') : '未声明';
    const asked = found.species.length > 0 ? `，不覆盖 ${found.species.join('、')}` : '';
    uncoveredIntentLines.push(`- 未覆盖意图：${label} —— 目录里只有 ${[...new Set(caps.map((c) => c.sourceId))].join('、')}（物种范围：${scopeText}）${asked}；上面给的是同物种的其它能力，不是本问题的答案`);
  }
  if (uncoveredIntents.length > 2) {
    uncoveredIntentLines.push(`- 另有 ${uncoveredIntents.length - 2} 个意图未覆盖（未逐条展开）`);
  }

  /**
   * 逐物种交代（2026-10-31 负责人口径）。
   *
   * 只在**确有物种没有被候选回答**时才渲染：单物种、候选覆盖得住时，
   * 「识别：物种=小麦」与候选块的「命中：物种=小麦族」已经是交代，再列一遍是噪音 + 白烧预算。
   *
   * 候选源按源合并成一行，缺口物种每个一行：多物种题（L1 有 7 个物种）如果逐个一行，
   * 光这一段就会挤掉候选、逼 `finish()` 从中间截断——那又把「另有 N 个命中源未展示」切没了。
   */
  const verdictLines = (): string[] => {
    const covered = verdicts.filter((verdict) => verdict.status === 'candidate');
    const gaps = verdicts.filter((verdict) => verdict.status !== 'candidate');
    if (gaps.length === 0) return [];
    const lines = ['逐物种交代（「有源覆盖但没有…」是能力缺口，不是物种没人接）：'];
    if (covered.length > 0) {
      lines.push(`- 命中：${covered.map((verdict) => `${verdict.species}→${verdict.sources.join('/')}`).join('、')}`);
    }
    for (const verdict of gaps) {
      if (verdict.status === 'no-source') {
        lines.push(`- ${verdict.species}：不在已接源覆盖范围（没有任何源按物种覆盖）`);
      } else if (verdict.status === 'named-miss') {
        lines.push(`- ${verdict.species}：点名源 ${found.sources.join('、')} 不覆盖该物种`);
      } else {
        lines.push(`- ${verdict.species}：${coverPhrase(verdict.sources)}，但没有「${intentText}」类工具`);
      }
    }
    return lines;
  };

  /**
   * 渲染前 `keep` 个源，其余按**字节预算**决定是否展示。
   *
   * v2.2 要求"全部命中源的候选"，所以不再用固定 5 的硬上限；
   * 但正文有 1408 B 预算，装不下时必须**明说还有几个源没展示**，
   * 不许靠 `finish()` 的截断把源静默吞掉（那正是 A4 被藏掉 ensemblplants 的同类问题）。
   */
  /**
   * top-3 选型卡（正文）：把"选哪个"直接写出来，而不是让模型从候选清单里自己挑。
   *
   * 每条只写**可核对**的理由（点名源/命中意图/输入形状/链上第几步）与区分信息
   * （何时改用后面的工具 / P0 重叠对的成对文案），不写"相关"这类空话。
   * 放在候选块之前：`finish()` 超预算从尾部截断，卡是主交付，不能被明细挤掉。
   */
  /**
   * 选型卡正文。`compact` 只保留"工具 + 一句为什么"，用于正文吃紧时**先压卡、不藏源**：
   * 候选源列表是既有契约，卡是新交付；两者冲突时不能拿"另有 N 个命中源未展示"换卡。
   */
  const selectionLines = (compact: boolean): string[] => {
    if (selection.cards.length === 0) return [];
    const lines = [compact ? '选型：' : '选型 top-3（本地重排，未改工具描述）：'];
    selection.cards.forEach((card, index) => {
      // 一条卡一行：工具（源）—为什么｜何时换别的｜P0 重叠时成对消歧。
      if (compact) {
        lines.push(`${index + 1}. ${card.tool}—${card.why.replace('命中意图 ', '')}`);
        return;
      }
      // 用 1./2./3. 而不是 ①：圈号是候选源区块的编号，卡复用会让"命中 N 源"的计数对不上。
      const parts = [`${index + 1}. ${card.tool}（${card.sourceId}）—${card.why}`];
      if (card.whenOther) parts.push(card.whenOther);
      for (const entry of card.disambiguation ?? []) {
        parts.push(`与 ${entry.withTool} 区分：${entry.useThis}／${entry.useOther}`);
      }
      lines.push(parts.join('｜'));
    });
    return lines;
  };

  const renderBody = (keep: number, compactCards = false): string[] => {
    const shown = grouped.slice(0, keep);
    const lines: string[] = [`识别：物种=${speciesText}；意图=${intentText}`, header];
    // 逐物种交代放在候选之前：它先回答"每个物种怎么样"，候选块才是明细。
    // 顺序还有个硬理由——`finish()` 超预算从**尾部**截断，放在前面保证这段不会被切掉。
    lines.push(...verdictLines());
    // 展开结算/软硬上限警告先于选型卡：warning 不能被卡的字节挤掉
    lines.push(...expansionLines());
    lines.push(...selectionLines(compactCards));
    /**
     * 「另有 N 个命中源未展示」放在候选块**之前**：`finish()` 超预算从尾部截断，
     * 放尾部会在候选较多时连同提示一起被切掉（2026-11-23 第 16 源接入后复现：
     * 10 源那题的提示被截断）。命中数/候选集在 raw 里仍是完整的。
     */
    if (keep < grouped.length) {
      lines.push(`另有 ${grouped.length - keep} 个命中源未展示（受输出预算所限，不是没命中；可加 species_hint/intent_hint 缩小范围后重问）`);
    }
    shown.forEach((group, index) => {
      /**
       * 档位（2026-11-03 A 方案）只陈述**本会话装没装**，不暗示质量：
       * 静态模式在启用集内 → 「默认可调用」；不在 → 「需订阅（…）」。
       * 按需模式则按**本会话已展开**判：全部加载 → 已展开；部分 → 已展开 x/y；一个都没有 → 未展开。
       */
      const mapped = group.installed && expansionOutcome !== undefined
        ? (() => {
          const loaded = group.tools.filter((tool) => isLoaded(tool));
          if (loaded.length === group.tools.length) return '已展开，可直接调用';
          if (loaded.length > 0) return `已展开 ${loaded.length}/${group.tools.length}（其余可再次 find 展开）`;
          return '未展开（本次受会话上限限制）';
        })()
        : (group.installed
          ? '默认可调用'
          : `需订阅（本会话未加载 ${group.sourceId}，目录登记 ${catalogToolCount(group.sourceId)} 个工具）`);
      const tier = mapped;
      lines.push(`${circled(index)} ${group.sourceId}｜${group.semantics}｜${tier}`);
      lines.push(`   命中：物种=${group.speciesLabels.join('、') || '不限'}；意图=${group.intentLabels.join('、')}`);
      lines.push(`   工具：${group.tools.join('、')}`);
      if (!group.installed) {
        // D4① 可执行的加装路径；不给路径，这一档等于只说"没有"
        lines.push(`   加装：需服务端启用该源（当前仅支持服务端配置），启用后重开会话`);
      }
      lines.push(`   盲区：${group.blindSpots.slice(0, 3).join('；')}`);
    });
    // 未加载源单独成块（只出现一次）；候选区与命中数都不含它们（D6 等式不被污染）
    lines.push(...unloadedBlock());
    lines.push(...uncoveredIntentLines);
    // 「下一步」只指向**本会话真的能调**的工具：按需模式下若一个都没展开，
    // 还写"直接调 xxx"就是让模型去调一个它看不到的工具（R4 的同类错误）。
    const readyTool = grouped.flatMap((group) => group.tools).find((tool) => isLoaded(tool));
    lines.push(readyTool
      ? `下一步：直接调 ${readyTool}（本次会话已加载该工具，无需激活），参数见其 schema。`
      : '下一步：本会话还没有展开任何候选工具；请按上面的展开说明处理（新会话 / 显式订阅 / 缩小问题）。');
    return lines;
  };

  const budget = bodyBudgetFor(tail);
  let keep = grouped.length;
  let bodyLines = renderBody(keep);
  while (utf8Bytes(bodyLines.join('\n')) > budget && keep > 1) {
    keep -= 1;
    bodyLines = renderBody(keep);
  }
  /**
   * 卡把正文撑爆时，**先压卡再减源**：卡片的全量文案（何时换别的/消歧）是增强信息，
   * 候选源列表是既有契约。压卡后能多展示源，就用压卡版本。
   */
  if (keep < grouped.length) {
    let compactKeep = grouped.length;
    let compactLines = renderBody(compactKeep, true);
    while (utf8Bytes(compactLines.join('\n')) > budget && compactKeep > 1) {
      compactKeep -= 1;
      compactLines = renderBody(compactKeep, true);
    }
    if (compactKeep > keep) {
      keep = compactKeep;
      bodyLines = compactLines;
    }
  }

  /**
   * 有候选时**不输出**"接近但不覆盖"节。
   * 理由：此时"ic4r 不覆盖小麦"这类条目没有任何决策价值，只会稀释真正的候选；
   * 契约里这一节本身就标注"可省"。缺口/线索只在状态 B（0 候选）时输出，那里它才是解释。
   */

  return finish(bodyLines.join('\n'), tail, {
    recognized: found,
    /**
     * `raw.candidates` 给**全部命中源**（v2.2 口径），不只是正文装得下的那几个：
     * 正文受 1408 B 预算限制、并在装不下时明说"另有 N 个源未展示"，
     * 结构化字段必须保留完整命中集，否则下游按 raw 核对会以为源被漏掉。
     */
    candidates: grouped.map((group) => ({ sourceId: group.sourceId, tools: group.tools, installed: group.installed })),
    /** 未加载的命中源（D7/T1）：候选区不含它们，这里单列；T5 门在物种判不了时为空 */
    unloadedSources,
    gaps,
    clues,
    state: 'ok',
    speciesVerdicts: verdicts,
    candidateSets: plan.steps,
    selection,
    ...(expansionOutcome ? { expansion: expansionOutcome } : {}),
  });
}

/**
 * 候选源的圈号。①–⑳ 是同一套符号（U+2460 起连续 20 个），超过 20 个源才退化成 `(n)`。
 *
 * 只写到 ⑤ 时，第 6 个源会渲染成 `6. wheatomics｜…`，与前五个不是一套符号（2026-10-31 检索负责人指出）。
 * 判据脚本按 `[①-⑳] ` 前缀数渲染了几个源，符号一乱就会把「渲染 1 源 / 命中 6 源」算错。
 */
function circled(index: number): string {
  return index < 20 ? String.fromCharCode(0x2460 + index) : `(${index + 1})`;
}

function summarize(question: string): string {
  const text = question.trim();
  return text.length <= 40 ? text : `${text.slice(0, 39)}…`;
}

/**
 * 拼装最终文本：**先扣免责行与尾注**，正文超预算才截断；免责行与尾注永不截断。
 *
 * 顺序必须是"先扣后截"：`truncateToBytes` 只按预算切，不判断哪些内容不能切。
 * 早先把 DISCLAIMER 拼在 body 里、只预留 tail，正文一超限就把"未探测上游"说明切掉
 * （RETR-09 同类缺陷，审查在 hub_status 上复现、此处为同类风险）。
 */
function finish(
  body: string,
  tail: string,
  raw: FindSourcesOutput['raw'],
): FindSourcesOutput {
  /**
   * 早退路径（题级硬门/未识别物种/零候选）也要带 selection：
   * 方案 ② 的宿主据此决定「候选路径 / 全量兜底 / 硬拒答」，而不是靠 `candidates=[]` 反推。
   * - 计算/分析题与 OCL 命中：硬拒答；
   * - 其余零候选：规则判不了覆盖 → 全量兜底（模型看压缩全量后自行选/拒）。
   */
  const withSelection: FindSourcesOutput['raw'] = raw.selection || raw.state === 'ok'
    ? raw
    : {
      ...raw,
      selection: {
        mode: raw.computation ? 'refused' as const : 'fallback' as const,
        fallback: !raw.computation,
        fallbackReasons: raw.computation ? ['题级硬门：计算/分析任务'] : ['无候选'],
        uncertainReasons: [],
        tools: [],
        candidateCount: 0,
        stepCount: 0,
        missingSteps: 0,
      },
    };
  const budget = bodyBudgetFor(tail);
  if (budget <= 0) {
    throw new Error('hub_find_sources 的免责行与尾注已超出渲染预算，无法保证出处完整');
  }
  const clipped = truncateToBytes(body, budget);
  const text = [
    clipped.text,
    clipped.truncated ? TRUNCATE_MARKER : '',
    DISCLAIMER,
    tail,
  ].filter((part) => part !== '').join('\n');
  if (utf8Bytes(text) > currentMaxBytes()) {
    throw new Error('hub_find_sources 输出预算不变量被破坏');
  }
  return { text, raw: withSelection };
}

export interface CatalogSnapshot {
  readonly version: string;
  readonly sourceCount: number;
  readonly toolCount: number;
  /**
   * 本服务实际注册的业务工具名。装配时从注册表取，**必须是运行时值**：
   * 子集启用（`createRegistry({ enabled })`）时它与全局能力目录不同，
   * 不求交就会推荐不存在的工具并承诺可调用（RETR-12）。
   */
  readonly enabledTools?: readonly string[];
  /**
   * 按需展开会话（只有 on-demand 模式传）：给了它，候选会按 top-N 装进本会话并发通知。
   * 不传 = 切换前的静态语义（候选本来就在 tools/list 里）。
   */
  readonly expansion?: ExpansionSession;
}

/**
 * 工厂：把「目录快照」（版本与规模）注入工具。
 *
 * 为什么不用 ctx：ToolContext 只有 http/signal，加字段等于改公共契约；
 * 而版本与规模在装配时就已知，注入进来最简单，也不让检索工具去碰 registry。
 */
export function createFindSourcesTool(snapshot: CatalogSnapshot): ToolDefinition {
  const tool: ToolDefinition = {
    name: 'hub_find_sources',
    description:
      '不知道哪个数据库能回答时先用它：给一句自然语言问题（可带 species_hint/intent_hint），'
      + '返回候选源与可直接调用的工具名、命中依据与盲区；没有覆盖会如实说「未覆盖」而不是「数据不存在」。'
      + '它是本地目录查询，不发任何上游请求，也不代替具体工具作答。'
      + (snapshot.expansion
        ? '本服务默认只下发 2 个元工具；调用它后，命中的业务工具会被**展开进本会话**（每次最多 5 个），'
          + '接着就能直接调用新增工具，不需要重连或重启。'
        : ''),
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '自然语言问题，例如「小麦里调控春化的已知基因」' },
        species_hint: { type: 'string', description: '可选：物种提示（中文/拉丁名/俗名），用于兜底识别' },
        intent_hint: { type: 'string', description: '可选：意图提示（如 表达 / 变异 / 同源 / 序列）' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    async run(args): Promise<ToolResult> {
      validateArgs(tool, args);
      const input: FindSourcesInput = {
        question: String(args.question ?? ''),
        speciesHint: args.species_hint === undefined ? undefined : String(args.species_hint),
        intentHint: args.intent_hint === undefined ? undefined : String(args.intent_hint),
      };
      const result = findSources(input, {
        version: snapshot.version,
        sourceCount: snapshot.sourceCount,
        toolCount: snapshot.toolCount,
        enabledTools: snapshot.enabledTools,
        ...(snapshot.expansion ? { expansion: snapshot.expansion } : {}),
      });
      return {
        text: result.text,
        raw: result.raw,
        meta: {
          sourceId: 'hub',
          request: `LOCAL hub_find_sources(question=${input.question})`,
          url: 'local://capability-catalog',
          status: 200,
          durationMs: 1,
          at: new Date().toISOString(),
        },
      };
    },
  };
  return tool;
}
