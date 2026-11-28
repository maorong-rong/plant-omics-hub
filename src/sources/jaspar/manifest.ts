import type { SourceManifest } from '../../core/types.js';

/**
 * JASPAR（转录因子结合矩阵库）—— 第 15 源。
 *
 * 定级 T1：有文档化的 JSON API（`https://jaspar.elixir.no/api/v1/docs/`，2026-11-23
 * 实测 200 / 224,169 B 的 HTML 文档页，列出 matrix / species / taxon / releases 等路径），
 * 参数化 URL 与 JSON 信封都稳定。
 *
 * 2026-11-23 本机匿名实测（证据见 `src/sources/jaspar/fixtures/README.md` 与 `runs/jaspar/`）：
 *   - `GET /api/v1/matrix/?tax_group=plants` → 200 / 2,335 B，`count=1745`
 *     （**植物组全部矩阵版本**；加 `version=latest` 后 `count=1100`）。
 *   - `GET /api/v1/matrix/MA0570.3/` → 200 / 849 B；PFM 10 列，class=`Basic leucine zipper factors (bZIP)`。
 *   - `GET /api/v1/matrix/MA9999.9/` → 404 / 23 B `{"detail":"Not found."}`（DRF 通用 404）。
 *   - `GET /api/v1/releases/` → 200 / 1,735 B；release 11（year 2026，release_date 2025-12-31，
 *     PubMed 41325984，doi 10.1093/nar/gkaf1209）。
 *   - `GET /api/v1/about/` → 200 / 41,313 B，可见原文 “licensed under the Creative Commons
 *     Attribution 4.0 International License”，JSON-LD 写 "license": "CC BY 4.0"。
 *
 * **口径**：JASPAR 给的是 TF 结合矩阵（PFM/PWM），不是「某个 TF 调控某个基因」的实测关系；
 * 矩阵按 TF 名称/家族组织，**不带任何物种基因模型 ID**（TraesCS… / Os… / AT…），
 * 本仓不做隐式映射。
 */
export const manifest: SourceManifest = {
  id: 'jaspar',
  displayName: '转录因子结合矩阵库（JASPAR）',
  services: ['motif'],
  homepage: 'https://jaspar.elixir.no/',
  apiBase: 'https://jaspar.elixir.no/api/v1',
  tier: 'T1',
  docs: 'https://jaspar.elixir.no/api/v1/docs/',
  auth: 'none',
  /** 只列本仓实测有植物矩阵的四种主粮/模式作物；不按 59 个物种目录声称覆盖。 */
  species: [
    'Triticum aestivum',
    'Oryza sativa',
    'Zea mays',
    'Arabidopsis thaliana',
  ],
  network: 'direct',
  probe: {
    path: '/matrix/MA0570/',
    expectStatus: 200,
    expect: 'json',
  },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    ms: 1378,
    note: '矩阵详情 MA0570（base ID，返回最新版 MA0570.3）200 / 849 B / 1,378 ms（第 1 次尝试）；同一时段实测 '
      + 'tax_group=plants 列表 200 / 2,335 B（count 1,745，含历史版本）、'
      + 'version=latest 200 / 2,349 B（count 1,100）、releases 200 / 1,735 B（release 11）、'
      + 'about 200 / 41,313 B（CC BY 4.0）。',
  },
  versionNote:
    'release 11（year 2026）：`/api/v1/releases/` 的 `release_number=11`、`year=2026`、'
    + '`release_date=2025-12-31`、`pubmed_id=41325984`、`doi=10.1093/nar/gkaf1209`；'
    + '引用格式：Baydar Ovek D, et al. JASPAR 2026: expansion of transcription factor binding profiles '
    + 'and integration of deep learning models. Nucleic Acids Res. 2026 Jan 6;54(D1):D184-D193。'
    + '矩阵自身另有 `version`（如 MA0570.3 的 3）；列表端点不带版本参数时**包含历史版本**'
    + '（植物组 1,745），带 `version=latest` 时每个 base_id 只留最新版（1,100）。两种计数不能混用。',
  caveats: [
    '**motif ≠ 调控关系**：JASPAR 给的是 TF 结合矩阵（PFM/PWM），不是「某 TF 调控某基因」的实测关系；'
      + '本仓不提供靶基因预测、调控网络、差异结合或按序列扫描打分',
    '**矩阵不带物种基因模型 ID**：矩阵按 TF 名称/家族组织，只有 TF 名（如 ABF1）与 UniProt/PubMed；'
      + '与小麦 `TraesCS…`、水稻 `Os…`、拟南芥 `AT…` 的对应需要另行做序列/文献映射，本仓不做隐式映射',
    '**植物覆盖按实测**：植物组 1,745 条矩阵（含历史版本）/ 1,100 条最新版本，来自 59 个物种目录'
      + '中实测有植物矩阵的那些；不按 1,745 这个总数暗示覆盖全部植物，也不按目录物种数声称覆盖',
    '**列表端点不含 class/family/species/长度**：要这三类信息必须对单条取详情（jaspar_motif），'
      + '或 jaspar_motifs 开 include_details=true（当页最多 10 条，额外请求）',
    '不存在的 matrix 编号返回 **404 + DRF 通用 `{"detail":"Not found."}`**，与「路径写错」同形，'
      + '不能当作「该 motif 不存在」；本仓不为此注册 not-found 哨兵，六态按 AMBIGUOUS_NO_DATA 处理',
    '`tf_class` / `tf_family` 是**上游子串匹配**，同一个词可能命中多个 class（如 MADS 命中 MADS box factors）；'
      + '返回的成员 = 有矩阵的 TF 名，不代表该家族全部基因',
    '许可 **CC BY 4.0**（about 页可见原文 “licensed under the Creative Commons Attribution 4.0 '
      + 'International License”，JSON-LD 写 "license": "CC BY 4.0"）；再分发/商用需署名，引用需带 JASPAR 论文与 release 编号。'
      + '矩阵数据与网站内容的许可范围未逐项区分，不推断数据集之外的条款',
  ],
};
