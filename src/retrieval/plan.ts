/**
 * 规则层的候选集/步骤视图（方案 ② 第一阶段）。
 *
 * 这里**不做最终选择**：只把规则已经召回的候选按分句/步骤分组，并附上
 * 「为什么入选」与「缺哪一步」，交给上层（模型）在少量候选里选。
 *
 * 不做的事（按第一阶段范围）：全量 10 个步骤模板、embedding 语义距离、
 * 多轮对话式规划。步骤顺序只来自：① 用户写的分句顺序；② `consumes/produces`
 * 依赖边；不靠打分把某类工具硬推到前面。
 */

import type { IntentId } from './capability-catalog.js';
import {
  producesSatisfies,
  STEP_CONTRACTS,
  STEP_ROLE_ORDER,
  type EntityKind,
  type StepRole,
} from './step-contracts.js';

/** 一个分句的识别结果（由 find-sources 提供；与 `Clause` 的物种/意图同源）。 */
export interface PlanClauseInput {
  readonly index: number;
  readonly text: string;
  readonly cue?: 'first' | 'then' | 'last';
  readonly species: readonly string[];
  readonly intents: readonly IntentId[];
  readonly namedSources: readonly string[];
  readonly anaphora: boolean;
}

/** 规则召回的一个候选（已带入选理由）。 */
export interface PlanCandidate {
  readonly tool: string;
  readonly sourceId: string;
  readonly role: StepRole;
  readonly intents: readonly IntentId[];
  readonly reasons: readonly string[];
}

export interface PlanStep {
  /** 从 1 开始，保留用户分句顺序。 */
  readonly step: number;
  readonly text: string;
  readonly cue?: 'first' | 'then' | 'last';
  readonly status: 'ok' | 'missing';
  /** 该步骤是否含指代/显式连接词（缺步兜底只对这类步骤启用）。 */
  readonly anaphora: boolean;
  /** 依赖的前步 step 号（1-based）；空 = 无前件。 */
  readonly dependsOn: readonly number[];
  readonly candidates: readonly PlanCandidate[];
}

export interface CandidatePlan {
  readonly steps: readonly PlanStep[];
  /** 按步骤顺序拍平、按工具名去重。 */
  readonly flat: readonly PlanCandidate[];
  readonly missingSteps: number;
}

/** 步骤内排序：先按 role 兜底（只在同一分句、无依赖边时用），再按原始召回顺序。 */
function sortByRole(candidates: readonly PlanCandidate[]): PlanCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) =>
      STEP_ROLE_ORDER[a.candidate.role] - STEP_ROLE_ORDER[b.candidate.role]
      || a.index - b.index)
    .map((item) => item.candidate);
}

/**
 * 把已召回候选按分句分组。
 *
 * 单分句（`clauses.length === 0`）时保留原样：一个步骤装全部候选，
 * 不因为方案 ② 把普通单步问题拆碎。
 */
export function buildCandidateSets(
  question: string,
  clauses: readonly PlanClauseInput[],
  candidates: readonly PlanCandidate[],
): CandidatePlan {
  if (clauses.length === 0) {
    const step: PlanStep = {
      step: 1,
      text: question,
      status: candidates.length > 0 ? 'ok' : 'missing',
      anaphora: false,
      dependsOn: [],
      candidates: sortByRole(candidates),
    };
    return { steps: [step], flat: dedupe(candidates), missingSteps: candidates.length > 0 ? 0 : 1 };
  }

  const steps: PlanStep[] = clauses.map((clause) => ({
    step: clause.index + 1,
    text: clause.text,
    ...(clause.cue ? { cue: clause.cue } : {}),
    status: 'ok',
    anaphora: clause.anaphora,
    dependsOn: [],
    candidates: [],
  }));
  const assigned = new Map<number, PlanCandidate[]>(steps.map((step) => [step.step, []]));

  for (const candidate of candidates) {
    // 优先按意图归位；只有意图分句都认领不了时，才退到点名源，最后才放第一段。
    // 不能反过来：一个分句只点名了源、没有意图时，会把别的分句（意图不同）的候选
    // 抢到本步（dev D036 实测）。
    const matching = clauses.filter((clause) =>
      clause.intents.length > 0 && clause.intents.some((id) => candidate.intents.includes(id)));
    /**
     * 同一意图在两个分句都出现时（「先找项目，再查表达」）：
     * 发现/解析类放前一步，取数/转换/汇总类放后一步。用户写反顺序时，
     * 这里会按角色把取数放后——设计文档 §4.1 说分句顺序优先，本阶段的取舍是
     * **先保证依赖边（produces → consumes）成立**，反序留给后续 planner 处理，
     * 并在 `dependsOn` 里如实记录。这个取舍写进报告，不藏。
     */
    const forward = candidate.role === 'discover' || candidate.role === 'resolve';
    const byIntent = matching.length > 0
      ? (forward ? matching[0]! : matching[matching.length - 1]!)
      : undefined;
    const bySource = clauses.find((clause) =>
      clause.namedSources.length > 0 && clause.namedSources.includes(candidate.sourceId));
    const target = byIntent ?? bySource;
    // 没有分句认领的候选不能静默丢弃：放进第一段，并保留“为什么入选”的理由。
    const stepNumber = target ? target.index + 1 : 1;
    assigned.get(stepNumber)!.push(candidate);
  }

  const filled: PlanStep[] = steps.map((step) => {
    const list = sortByRole(assigned.get(step.step) ?? []);
    const clause = clauses[step.step - 1]!;
    return {
      ...step,
      status: list.length > 0
        || !clause.intents.some((id) => id !== 'catalog')
        ? 'ok'
        : 'missing',
      candidates: list,
    };
  });

  // 依赖边：后步的 consumes 被前步的 produces 满足时，记下 dependsOn（不重排分句顺序）。
  const withDeps: PlanStep[] = filled.map((step) => {
    const deps = new Set<number>();
    for (const candidate of step.candidates) {
      for (let index = 0; index < step.step - 1; index += 1) {
        const earlier = filled[index]!;
        const consumed = consumersOf(candidate.tool);
        const produced = earlier.candidates.flatMap((item) => producersOf(item.tool));
        if (consumed.some((target) => produced.some((source) => producesSatisfies(source, target)))) {
          deps.add(earlier.step);
        }
      }
    }
    return { ...step, dependsOn: [...deps].sort((a, b) => a - b) };
  });

  return {
    steps: withDeps,
    flat: dedupe(withDeps.flatMap((step) => step.candidates)),
    missingSteps: withDeps.filter((step) => step.status === 'missing').length,
  };
}

/**
 * 给模型看的候选：按步骤**轮转**取前 `limit` 个，保证多步题不会 5 个名额全被
 * 后步工具占满（那正是当前扁平 ranking 的毛病）。
 */
export function pickRoundRobin(plan: CandidatePlan, limit = 5): string[] {
  const picked: string[] = [];
  const rounds = Math.max(0, ...plan.steps.map((step) => step.candidates.length));
  for (let round = 0; round < rounds && picked.length < limit; round += 1) {
    for (const step of plan.steps) {
      if (picked.length >= limit) break;
      const candidate = step.candidates[round];
      if (candidate && !picked.includes(candidate.tool)) picked.push(candidate.tool);
    }
  }
  return picked;
}

function dedupe(candidates: readonly PlanCandidate[]): PlanCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.tool)) return false;
    seen.add(candidate.tool);
    return true;
  });
}

function consumersOf(tool: string): readonly EntityKind[] {
  return STEP_CONTRACTS[tool]?.consumes ?? [];
}

function producersOf(tool: string): readonly EntityKind[] {
  return STEP_CONTRACTS[tool]?.produces ?? [];
}
