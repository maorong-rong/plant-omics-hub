import type { SourceManifest } from '../../core/types.js';

/**
 * Expression Atlas（EMBL-EBI GXA）—— 第 13 源。
 *
 * 定级 T1：有文档化的 JSON 接口（`/gxa/json/experiments`、`/gxa/json/experiments/<accession>`），
 * 2026-11-22 本机匿名 GET 实测 200 / `application/json`；矩阵与超录（SDRF / configuration.xml）
 * 走同站 FTP 目录（稳定参数化 URL，见 tools.ts）。
 *
 * 只把**小麦**列进 species：GXA 目录实测 4,562 个实验、覆盖多个 kingdom，但本仓只核了
 * `Triticum aestivum`（18 个实验，2026-11-22），不按目录规模声称其他物种覆盖。
 */
export const manifest: SourceManifest = {
  id: 'gxa',
  displayName: '表达图谱（Expression Atlas）',
  services: ['expression', 'sample-meta'],
  homepage: 'https://www.ebi.ac.uk/gxa/',
  apiBase: 'https://www.ebi.ac.uk/gxa',
  tier: 'T1',
  docs: 'https://www.ebi.ac.uk/gxa/help/index.html',
  auth: 'none',
  species: ['Triticum aestivum'],
  network: 'direct',
  probe: { path: '/json/experiments/E-MTAB-2137', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-22',
    ok: true,
    status: 200,
    ms: 2724,
    note: 'E-MTAB-2137 详情 200 / 12,435 B；实验目录 200 / 2,610,109 B（gzip 后 5.8 s）；'
      + 'raw counts HEAD 200 / 13,081,586 B；SDRF 200 / 42,509 B；configuration.xml 200 / 2,310 B；'
      + '不存在的 accession 返回 400 + {"error":"Experiment with accession … could not be found"}。',
  },
  versionNote:
    'not declared upstream：JSON 响应没有数据版本字段。实验页声明比对到 Ensembl Genomes release 41；'
    + '每个实验的 loadDate/lastUpdate 由实验目录返回。矩阵文件本身不带版本号。',
  caveats: [
    '**只实测小麦**：目录 4,562 个实验，但本仓只核了 Triticum aestivum（18 个，2026-11-22），'
      + '不声称其他物种可用；其他物种请先自己核对再使用',
    '**实验目录一次 2.6 MB / 4,562 条，且 `species` 查询参数被上游忽略**（实测传 Triticum aestivum 仍返回 4,562 条）；'
      + '本仓在本地过滤，并在同一进程内缓存 10 分钟，首次调用要拉全量',
    '**列表的 `numberOfAssays` 不是分组数，也不等于生物学重复数**；分组与重复必须读实验详情/configuration.xml。'
      + '`replicates` 是 assay group 内 assay 数，技术重复另由 `technical_replicate_id` 标出',
    '**raw counts 是 sample-level（30 个样本列）**；`tpm`/`fpkm` 文件是 **assay-group 级**（g1…g7），'
      + '不是 per-sample，不能拿来做组内重复稳定性',
    '**同一实验的 raw counts 与 tpm/fpkm 可能不是同一套基因 ID**：E-MTAB-2137 实测 raw counts 首列是 '
      + '`TRIAE_CS42_…`（TGACv1）；heatmap JSON 的基因行是 `TraesCS…02G…`（IWGSC 02G 代次），而 tpm/fpkm 文件'
      + '首列是混合的（开头 2,575 行 ENSRNA…）。两套/多套 ID 不能直接按行对齐；本仓只报首列扫描结果，不做换算',
    '**不在响应的地盘上写死注释小版本**：GXA JSON 没有注释版本字段，实验页只写 Ensembl Genomes release 41；'
      + '本仓记录 ID 代次（02G / TGACv1）与样例，不写 v1.0/v1.1/v2.1 猜测',
    '**许可**：copyrightable material 为 CC BY 4.0（可再分发/商用，需署名并引用 Expression Atlas）；'
      + '软件 Apache 2.0。再分发矩阵时保留出处',
    '**不接** gene query / heatmap / 差异表达 / 共表达 / 变异：本仓只有实验检索、矩阵下载、样本分组三件事',
  ],
};
