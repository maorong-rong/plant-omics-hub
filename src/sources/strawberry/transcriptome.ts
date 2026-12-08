import { SdhParamError } from './errors.js';

/**
 * SDH `/transcriptome/*` 新契约的本地适配（2026-12-08 实测）。
 *
 * 两件事必须显式，不能再依赖服务端默认值：
 *   1. `dataset` 的默认值已变成二倍体 `fragaria-vesca-strawberry-atlas-2026`；
 *      不指定就查八倍体 `FxaC_` 基因会得到站点 HTML 404。这里按基因 ID 前缀
 *      显式路由，无法判定就报 DATASET_REQUIRED，绝不猜。
 *   2. `/transcriptome/samples`、`/transcriptome/suggest` 新增了必填 query 参数；
 *      本仓五个公开工具目前都不调用这两个端点（工具总数锁 117，不新增工具），
 *      但适配层的统一请求入口会先做必填参数校验，避免以后接调用时再踩 400。
 */

/** 本仓只固定这两个已证实表达数据集（slug 来自 `/transcriptome/status`；不在这里铺全量枚举）。 */
export const EXPRESSION_DATASETS = {
  ananassaOrganAtlas: 'fragaria-ananassa-prjna508389-organ-atlas',
  vescaAtlas: 'fragaria-vesca-strawberry-atlas-2026',
} as const;

export type ExpressionDatasetRoute = 'explicit' | 'gene_prefix_FxaC' | 'gene_prefix_FvesChr';

export interface ResolvedExpressionDataset {
  dataset: string;
  route: ExpressionDatasetRoute;
}

/**
 * 取消对服务端默认 dataset 的隐式依赖。
 *
 * 路由只认两种**已证实**的 ID 风格：
 *   - `FxaC_...`：八倍体 Camarosa 注释，属于 `prjna508389` 器官图谱；
 *   - `FvesChr<chr>G<gene>`：二倍体 Hawaii-4 v6 注释，属于 vesca atlas。
 *
 * 刻意不写宽泛的 `^Fv`：`FvH4_...` 是 v4 注释、`Fves_...` 不是真实 ID 风格，
 * 把它们猜进 v6 atlas 只会把「数据集不匹配」变成上游 404。判不出就报错，不猜。
 */
export function resolveExpressionDataset(geneId: string, dataset?: string): ResolvedExpressionDataset {
  if (dataset !== undefined && dataset.trim() !== '') return { dataset, route: 'explicit' };
  if (geneId.startsWith('FxaC_')) {
    return { dataset: EXPRESSION_DATASETS.ananassaOrganAtlas, route: 'gene_prefix_FxaC' };
  }
  if (/^FvesChr\d+G\d+/.test(geneId)) {
    return { dataset: EXPRESSION_DATASETS.vescaAtlas, route: 'gene_prefix_FvesChr' };
  }
  throw new SdhParamError(
    'DATASET_REQUIRED',
    `无法由 geneId=${geneId} 的前缀判定表达数据集（尚未联网）。`
      + `请显式传 dataset，或使用已证实的 ID 风格：FxaC_* → ${EXPRESSION_DATASETS.ananassaOrganAtlas}；`
      + `FvesChr<染色体>G<编号>* → ${EXPRESSION_DATASETS.vescaAtlas}。`
      + 'Fves_*、FvH4_* 等未证实风格不会被猜测路由。',
  );
}

interface QueryContract {
  readonly required: readonly string[];
  readonly hint: string;
}

/**
 * 需要本地预检必填参数的 SDH 端点。
 *
 * 只登记确实会被本仓请求、或已由 2026-12-08 OpenAPI 明确必填的端点；
 * 不在表里的路径不猜参数。`/transcriptome/samples` 与 `/transcriptome/suggest`
 * 当前没有公开工具调用（工具总数锁 117），但入口校验先就位，避免未来调用 400。
 */
export const SDH_QUERY_CONTRACTS: Readonly<Record<string, QueryContract>> = {
  '/transcriptome/search': {
    required: ['geneId'],
    hint: 'geneId 必填；dataset 可选，但本仓已改为按基因 ID 前缀显式路由，不依赖服务端默认值',
  },
  '/transcriptome/samples': {
    required: ['dataset'],
    hint: 'dataset 必填（2026-12-08 OpenAPI：不传参返回 400 Bad Request）',
  },
  '/transcriptome/suggest': {
    required: ['q'],
    hint: 'q 必填（2026-12-08 OpenAPI：不传参返回 400 Bad Request）；dataset/limit 可选',
  },
};

/** 联网前校验必填 query 参数；缺失时给端点级提示。 */
export function assertSdhQueryContract(path: string, query: Readonly<Record<string, unknown>>): void {
  const contract = SDH_QUERY_CONTRACTS[path];
  if (!contract) return;
  const missing = contract.required.filter((key) => {
    const value = query[key];
    return value === undefined || value === null || String(value).trim() === '';
  });
  if (missing.length > 0) {
    throw new SdhParamError(
      'PARAM_ERROR',
      `${path} 缺少必填参数：${missing.join('、')}（尚未联网）。${contract.hint}`,
    );
  }
}
