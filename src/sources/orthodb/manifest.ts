import type { SourceManifest } from '../../core/types.js';

/**
 * OrthoDB —— 第 15 源（直系同源组 / 跨物种 OG）。
 *
 * 定级 T1：有文档化的 URL/JSON 接口
 * （`https://www.ezlab.org/orthodb_v13_userguide.html#api`），2026-11-23 本机匿名
 * GET 实测 JSON；`/orthodb_release_id` 给出 `v13.0` 与 `v12.2` 两代。
 *
 * 只做**查询级**（search / og / species），不做整包镜像：`/v12/download/` 与
 * `/v13/download/` 实测 403（nginx 153 B），403 不是「数据不存在」。
 *
 * 只把**已核到**的四种作物列进 species：v13 的 `species?clade=33090` 目录有 413 个
 * Viridiplantae 物种，但本仓只核了小麦/水稻/玉米/拟南芥的 taxon_id；不按目录规模
 * 声称覆盖全部植物。
 */
export const manifest: SourceManifest = {
  id: 'orthodb',
  displayName: '直系同源组数据库（OrthoDB）',
  services: ['homology', 'taxonomy'],
  homepage: 'https://www.orthodb.org/',
  apiBase: 'https://data.orthodb.org',
  tier: 'T1',
  docs: 'https://www.ezlab.org/orthodb_v13_userguide.html#api',
  auth: 'none',
  species: ['Triticum aestivum', 'Oryza sativa', 'Zea mays', 'Arabidopsis thaliana'],
  network: 'direct',
  probe: {
    // 同时覆盖 JSON、search 端点与 level 过滤：只给关键词会把 2759（Eukaryota）层级的 OG 也带出来。
    path: `/v13/search?query=Arabidopsis&level=33090&take=5`,
    expectStatus: 200,
    expect: 'json',
  },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    ms: 2105,
    note: 'v13 search（query=Arabidopsis&level=33090&take=5）probe 200 / 1,094 B / 2,105 ms（fixture 抓取同端点 948 ms）；'
      + '旧实测 ODB2-01（v12 `search?query=Arabidopsis%20thaliana`）复现 200 / 21,083 B / 1.28 s，'
      + 'v13 同查询 200 / 21,210 B / 6.14 s；ODB2-02（v12 `/download/`）复现 403 / 153 B / 5.50 s，'
      + 'v13 `/download/` 同 403 / 153 B；ODB7-01 首页 200 / 12,807 B（JSON-LD 写 CC BY 4.0）。'
      + '物种目录 v13 `species?clade=33090` 200 / 61,686 B / 413 物种 / 1.43 s。',
  },
  versionNote:
    'API release_id：`/v13/orthodb_release_id` = **v13.0**，`/current/orthodb_release_id` 同为 v13.0，'
    + '站点首页也显示 v13.0（2026-11-23 实测）；旧版 `/v12/...` 仍可访问，release_id = **v12.2**。'
    + '上游**没有给发布日期**：release_id 只有版本串，首页与用户指南没有 release date，'
    + '本仓不推断日期。OG/基因 ID **跨版本不保证继承**（用户指南原文：no any guaranteed inheritance），'
    + '所以本仓的 search / og / species 固定走 v13 路径，不把 v12 的 ID 映射到 v13。',
  caveats: [
    '**只做查询级，不做整包镜像**：`/v12/download/` 与 `/v13/download/` 2026-11-23 均实测 '
      + '403 / 153 B（nginx）；403 表示被拒/未授权，不能写成「数据不存在」。要 bulk 请去上游文件下载页，'
      + '本仓工具不提供批量下载或全库镜像',
    '**OG ≠ 基因家族，也 ≠ Pfam/InterPro 结构域家族**：OG 是直系同源组（一组物种的最后一个共同祖先'
      + '某个基因的全部后代）；组名可能来自 InterPro/GO 等功能注释，但不等于结构域家族，也不等于 '
      + 'MADS-box 这类基因家族。返回与文档都不混用',
    '**OG ID 是 v10+ 的 `<cluster>at<taxid>`**（如 `389263at33090`）；v10 之前是 `EOG…`，'
      + 'v12/v13 不保证沿用或继承。本仓只接受当前形式，不把 EOG 旧编号静默映射到新 ID',
    '**`group` 的物种数有两个口径**：`phyletic_profile.present_in` 是该 OG 实际出现的物种数，'
      + '`phyletic_profile.species_count` 是该层级（如 Viridiplantae 33090）的**总物种数**，'
      + '不是组内物种数；两者不能混用',
    '**成员表可能很大**：`/tab?id=<OG>` 一次返回该 OG 全部成员（实测 5,986 行 / 648,497 B 的组）；'
      + '正文只给摘要，完整 TSV 落到本地缓存并写 manifest（URL/状态/字节/sha256/取数时刻/许可）。'
      + '`pub_gene_id` 是上游给的**物种内公共编号/符号**（可能是组装特异 ID，也可能是 `LRIT1` 这类基因符号），'
      + '**不保证唯一**：实测 389263at33090 的 5,986 行里有 6 个 `(taxon, pub_gene_id)` 组合重复（多行共用符号）；'
      + '它不是跨物种可互换的 ID，也不能按外观换成 TAIR/IRGSP 等模型编号',
    '**404 的三种含义要分开**：`/group?id=<不存在的 ID>` 实测是 **HTTP 200 + `null`**（不是 404）；'
      + '`/og?id=…` 的 404 是**端点不存在**（api.og(id) 未实现），不是「OG 不存在」；'
      + '本仓不把 200+null 或 404 端点缺失判成 `NO_DATA_CONFIRMED`',
    '**species / level 不是同一个过滤**：`species` 是 NCBI taxid（可给 clade）或 OrthoDB leaf '
      + '`taxid_version`（如 `3702_0`），要求组内包含这些物种；`level` 是 orthology level 的 NCBI '
      + 'taxid（Viridiplantae=33090）。不同 level 的 OG 不能直接比大小',
    '许可：**CC BY 4.0**（首页 JSON-LD `license` 字段，2026-11-23 200 / 12,807 B 读到）。'
      + '引用：Kuznetsov D, Tegenfeldt F, Manni M, Seppey M, Berkeley M, Kriventseva EV, Zdobnov EM. '
      + 'OrthoDB v11: annotation of orthologs in the widest sampling of organismal diversity. '
      + 'Nucleic Acids Res. 2023;51(D1):D445–D451. PMID 36350662；doi:10.1093/nar/gkac998。'
      + '（用户指南 Cite us 段把 DOI 写成 gkac996，与 PubMed/首页 JSON-LD 的 gkac998 不一致；'
      + '本仓按 PubMed 记录 gkac998 引用。）',
  ],
};
