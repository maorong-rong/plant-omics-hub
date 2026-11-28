import type { SourceManifest } from '../../core/types.js';

/**
 * PlantCyc / PMN（植物代谢通路数据库）—— 第 22 源（按合并时 main 计数）。
 *
 * 定级 **T2**：没有文档化的 JSON API；数据是 PMN 官方文件服务上的 tab 分隔 dump
 * （`pathways/<db>_pathways.<yyyymmdd>`），配一个 GCS 桶列表 XML。下载页（T2 文档）
 * 写明了文件命名与列定义；本机 2026-11-24 匿名实测列表与文件均为 200。
 *
 * **注册边界**：`Complete Databases` 整库下载要填 license agreement form；本仓只做
 * **查询级**（目录 / 通路检索 / 单通路），从不请求注册整库包，也不提供整库镜像。
 * 单独列出的 tab 分隔文件可匿名取：aracyc_pathways 实测 200 / 1,285,793 B / 1.87 s，
 * 无 cookie / token。因此「注册拿不到账号」不是本源的卡点。
 *
 * **前端不可用但后端可用**：`https://ftp.plantcyc.org/...` 的 TLS 证书
 * 2026-11-22 03:11:19 GMT 已过期（CN=ftp.plantcyc.org，Let's Encrypt YR2），
 * `http://` 301 到同一 https 前端；`https://pmn.plantcyc.org/` 返回 200 / 212 B 的
 * Incapsula 机器人拦截页。工具改用 PMN 文件页自身内联脚本声明的后端
 * `BUCKET_URL = 'https://plantcyc-ftp.storage.googleapis.com'`（同一 bucket，证书有效），
 * 不靠关闭 TLS 校验绕过。
 *
 * 物种口径：目录里有 **581 个 `*_pathways.<date>` 文件**（每个文件是一个 PMN database，
 * 不等于 581 个独立物种）。本仓只把逐项核过的四种作物列进 `species`；工具本身按目录
 * 数据驱动，可查目录里出现的其它 database id，但不据此声称覆盖全部植物。
 */
export const manifest: SourceManifest = {
  id: 'plantcyc',
  displayName: '植物代谢通路数据库（PlantCyc / PMN）',
  services: ['taxonomy'],
  homepage: 'https://plantcyc.org/',
  apiBase: 'https://plantcyc-ftp.storage.googleapis.com',
  tier: 'T2',
  docs: 'https://plantcyc.org/downloads/',
  auth: 'none',
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Zea mays', 'Triticum aestivum'],
  network: 'direct',
  probe: {
    // 桶列表 XML，不是 JSON；T2 只看 200 + 正文，源级形状断言由 parseRootListing 覆盖。
    path: '/?prefix=pmn/Pathways/Data_dumps/&delimiter=/',
    expectStatus: 200,
    expect: 'any',
  },
  lastProbe: {
    date: '2026-11-24',
    ok: true,
    status: 200,
    ms: 1068,
    note: '桶根列表 200 / 2,487 B / 1.07 s（19 个 release 前缀，含 PMN12.5 / PMN15.5）；当前 `PMN17_December2025` 的 '
      + '`pathways/` 目录 200 / 184,171 B / 1.37 s（582 个 Contents：581 个文件 + 1 个零字节目录占位）；'
      + '`aracyc_pathways.20261021` 200 / 1,285,793 B / 1.87 s；'
      + '`ftp.plantcyc.org` 同路径 TLS 证书过期（HTTP 000），`pmn.plantcyc.org` 200 / 212 B 是 Incapsula 拦截页。',
  },
  versionNote:
    '当前 release 目录：**PMN17_December2025**（桶根列表按 PMN 编号取最大）。'
    + '目录内本次文件后缀统一为 **20261021**（`aracyc_pathways.20261021` 等）；'
    + 'release 目录名写 December2025、文件日期写 20261021，两者不一致时**都记录、不推断发布日期**。'
    + '通路 ID 与基因 ID 由 Pathway Tools 的 frame ID 体系给出；本仓不做跨物种 ID 映射。',
  caveats: [
    '**只做查询级，不碰注册整库包**：`Complete Databases` 要填 license agreement form；'
      + '本仓只读 PMN 文件服务上单列的 tab 分隔 `pathways` 文件，一次一个 database，'
      + '不提供整库下载、全库镜像或批量拉取全部 581 个文件',
    '**目录数 ≠ 物种数**：`pathways/` 下有 581 个 `*_pathways.<date>` 文件，每个文件对应一个 PMN database；'
      + '同一物种可能没有独立 database，而一个 database 通常对应一个物种/组装。本仓不把 581 说成 581 个物种',
    '**前端证书过期，工具走后端 bucket**：`https://ftp.plantcyc.org/...` 的证书 2026-11-22 03:11:19 GMT 过期；'
      + '`https://pmn.plantcyc.org/` 返回 Incapsula「Request unsuccessful」拦截页（200 / 212 B）。'
      + '工具使用 PMN 文件页内联脚本里的 `var BUCKET_URL = "https://plantcyc-ftp.storage.googleapis.com"`（页面因证书过期以 `curl -k` 读取，仅用于读出该常量；数据请求仍走有效证书），'
      + '它是同一 bucket 的公开后端；不关闭 TLS 校验、不伪造端点',
    '**一行是一组 (pathway, reaction, protein, gene) 元组，不是一个基因**：同一 pathway 会重复出现；'
      + '本仓按 distinct reaction-id / EC / protein-id / gene-id 聚合计数，`NIL` 表示上游该列为空，'
      + '不是 0，也不等于“没有基因”',
    '**通路表不含化合物**：`*_pathways` 只有 8 列（pathway-ID / pathway-name / reaction-id / EC / '
      + 'protein-id / protein-name / gene-id / gene-name）；小分子/化合物在另一个 `*_compounds` 文件里，'
      + '本仓不下载、不返回化合物表',
    '**pathway ID 与基因 ID 都是 Pathway Tools frame ID**（如 `PWY-6554` / `AT4G33150`），'
      + '不能按外观换成 KEGG/Plant Reactome 的编号；本仓不做跨库映射',
    '**没有整库版本号字段**：release 锚是目录名 `PMN17_December2025` + 文件日期 `20261021`，'
      + '上游未给发布日期；两者都不许按文件名猜成“2025-12 发布”',
    '许可：PMN 的 **Open Database License**（`terms-and-conditions` 原文：royalty-free、可修改、'
      + '可再分发，但衍生副本/再分发网站必须显著署名来源、保留版权与作者列表、说明修改）。'
      + '本仓与工具输出带来源与版本，不改写原数据；引用 PMN/PlantCyc（https://plantcyc.org/）',
  ],
};
