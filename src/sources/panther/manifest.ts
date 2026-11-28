import type { SourceManifest } from '../../core/types.js';

/**
 * PANTHER（蛋白家族分类系统）—— 第 23 源。
 *
 * 三个查询级出口：
 *   1. `panther_classify`：基因 → 家族/亚家族（走官方 REST `geneinfo`）；
 *   2. `panther_family`：家族 → 成员（走官方 REST `treeinfo`，可用 taxonFltr 收窄）；
 *   3. `panther_go`：家族 → GO 注释（走**本地缓存**的 PAINT 家族注释文件）。
 *
 * 可达性实测（2026-11-23，本机直连、匿名 GET）：
 *   - 官网 HTML（首页 / about.jsp / downloads/index.jsp / family.do）是 **Cloudflare 403**，
 *     响应头 `server: cloudflare`，Chrome / curl / Googlebot 三种 UA 都 403；
 *     这是云防护，不是缺 UA、也不是页面不存在。
 *   - REST `/services/oai/pantherdb/*` 能穿过同一 Cloudflare：
 *       `supportedgenomes` 200 / 32,016 B / 2.12 s；
 *       `supportedannotdatasets` 200 / 3,697 B；
 *       `geneinfo?organism=3702&geneInputList=AT1G01010` 200 / 1,907 B；
 *       `treeinfo?family=PTHR31989` 200 / 7,031,655 B / 5.90 s；
 *       加 `taxonFltr=3702` 后 200 / 70,128 B / 4.02 s；
 *       `ortholog/matchortho` 200 / 185 B。
 *   - round1 的 `familymember` / `family/members` / `family` / `gene` 路径是 404（Tomcat 自定义 404），
 *     官方 client（github.com/pantherdb/pantherapi-pyclient）用的是 `geneinfo`、`ortholog/matchortho`；
 *     `treeinfo` 由公开代码与实测确认。没有猜路径。
 *   - 静态数据主机 `https://data.pantherdb.org/PANTHER19.0/` 200 目录；`books/PTHR31989/` 200；
 *     `sequence_classifications/19.0/...` 200。静态主机不走 Cloudflare。
 *
 * 许可（**必须按未核实写，不能写成已获再分发许可**）：
 *   - 官网 about/downloads 是 403，当前数据层许可原文**未读到**。
 *   - 旧版 README 有字样：`panther_library/14.1/README`（200 / 4,210 B）说 HMM 可按
 *     InterPro Copyright agreement 自由再分发、商用无需特别许可但需引用，并受 GPL v2；
 *     `sequence_classifications/17.0/README`（200 / 6,570 B）只有 GPL v2 代码头，没有数据条款。
 *   - 本仓的判据：**代码 GPL 不能代替数据许可**。所以 family/tree/GO 的数据层许可是
 *     「未核实」；本项目按**本地研究用途缓存、不再分发**使用，不声称已获再分发许可。
 *
 * GO 证据码：
 *   - `geneinfo` 的 `annotation_list` 只有 `id` / `name`，没有 evidence 字段（三个基因实测）。
 *   - `panther_go` 的家族注释来自 PAINT 家族注释文件（PAINT_TreeGrafter_Annotations_TOTAL）：
 *     文件逐行只有 `PTHR…:ANn`、GO/PC 列表与 `PTN…` 节点，**不逐行给证据码**；
 *     该文件是 PAINT 祖先节点注释，PAINT 的注释方法对应 **IBA**（Inferred from Biological aspect
 *     of Ancestor）。工具正文按 IBA 标注并明说「文件未逐行给证据码，按 PAINT 方法记」，
 *     不把家族当实验验证的基因家族。
 *   - 需要逐条证据码的 gene→GO 数据在 `gene_association.paint_uniprot.gaf.gz`（401,856,535 B，
 *     首 5,000 行全为 IBA）与 `Pthr_GO_19.0.tsv.tar.gz`（237,704,095 B，解压 16,543,712,665 B）里；
 *     它们是 gene 级、体量大，不作为本单 3 个查询工具的数据底座。
 *
 * 缓存（已获作者 2026-11-23 批准）：
 *   - 只落本地 `~/.cache/plantomics/downloads/panther/<日期>/`，不入仓、不入 git、不进上下文；
 *   - 下载用 `npm run download -- <url> --source panther --expect-sha256 <sha>`（`src/download`）；
 *   - 家族注释文本 + 索引由 `npm run panther:index` 在本地生成；仓库只放索引/查询工具与
 *     `cache-manifest` 指针（URL / sha256 / 字节数 / 版本），不放数据本身。
 */
export const manifest: SourceManifest = {
  id: 'panther',
  displayName: '蛋白家族分类系统（PANTHER）',
  services: ['gene'],
  homepage: 'https://www.pantherdb.org/',
  apiBase: 'https://pantherdb.org/services/oai/pantherdb',
  // T1：官方 OpenAPI UI（/services/openAPISpec.jsp，200）与官方 client 存在；
  // 但机器可读 spec（/services/api/panther）在本机被 Cloudflare 403，所以 schema 校验
  // 按实测 fixture 做，不声称“自动 schema 校验”。
  tier: 'T1',
  docs: 'https://github.com/pantherdb/pantherapi-pyclient',
  auth: 'none',
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Triticum aestivum', 'Zea mays'],
  network: 'direct',
  probe: { path: '/supportedgenomes', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    ms: 2117,
    note: '`/supportedgenomes` 200 / 32,016 B / 2.12 s（application/json；`search.output.genomes.genome` 数组，'
      + '含 Arabidopsis thaliana taxon_id=3702）。同批 `supportedannotdatasets` 200 / 3,697 B、'
      + '`geneinfo` 200 / 1,907 B、`treeinfo` 200（PTHR31989；taxonFltr=3702 时 70,128 B / 4.02 s）、'
      + '`ortholog/matchortho` 200 / 185 B。官网 HTML 的 403 是 Cloudflare 云防护（三种 UA 都 403），已在正文说明。',
  },
  versionNote:
    'PANTHER 19.0：REST 响应 `search.product.version=19`；`supportedannotdatasets` 的 GO 数据集 '
    + 'release_date=2026-04-28。家族 GO 缓存文件 `PAINT_TreeGrafter_Annotations_TOTAL.txt.gz` '
    + 'Last-Modified 2026-08-28；PAINT GAF 头写 `PANTHER version: v.19.0`、`GO version: 2026-08-05`。'
    + '版本按这些锚点写；不按家族编号外观猜。',
  caveats: [
    '**官网 HTML 是 Cloudflare 403，不是缺 UA**：首页 / about.jsp / downloads/index.jsp / family.do 对 '
      + 'Chrome / curl / Googlebot 三种 UA 都回 403（`server: cloudflare`，`Attention Required!` / `Just a moment...`）。'
      + '能穿过同一 Cloudflare 的是 `/services/oai/pantherdb/*` JSON；不要因为 HTML 403 就写「PANTHER 不可达」',
    '**数据层许可未核实、不写成已获再分发许可**：官网 about/downloads 403，当前条款没读到；旧 README 只有 '
      + 'HMM 的 InterPro/GPL v2 字样，按「代码 GPL 不能代替数据许可」不外推到 family/tree/GO。'
      + '本项目只按**本地研究用途缓存、不再分发**；再分发/商用前必须自行取得许可',
    '**GO 证据码不是逐条读到的**：家族注释文件只有 GO/PC 列表，没有 evidence 列；`panther_go` 按 PAINT '
      + '方法统一标 **IBA**，并在正文写「文件未逐行给证据码」。不要把 PANTHER 家族写成「实验验证的基因家族」',
    '**`panther_go` 依赖本地缓存**：缓存未就位时工具明确报错并给出下载/建索引命令，**不返回空结果**。'
      + '缓存路径 `~/.cache/plantomics/downloads/panther/<日期>/`；数据不入仓、不进上下文',
    '**`panther_family` 的大响应**：`treeinfo` 不带 `taxonFltr` 时 PTHR31989 是 7.03 MB；'
      + '建议给 `organism`（taxid）让上游收窄到 70 KB。超大响应可能顶到本仓 45 s 总超时，'
      + '工具会报超时而不是「没有成员」',
    '**`treeinfo` 不带家族名**：只给 family id、SF id/name、成员；家族名用 `panther_classify` 按成员基因查。'
      + '家族分类是进化分类，不是实验验证的基因家族',
    '**GO 名称不在家族注释文件里**：`panther_go` 返回 GO ID + 证据码 + 节点计数；GO 名称用本仓 QuickGO / '
      + 'Planteome 工具取，不在 PANTHER 源里另抓一份本体',
    '**`geneinfo` 是基因级**：一个基因可映射到 family_id + sf_id；`unmapped_list` 是「未映射」，'
      + '不等于基因不存在。`treeinfo?family=<不存在>` 回 200 + `Invalid book id specified`，'
      + '工具按「该 family 没有树」呈现，不写成「PANTHER 没有这个家族」',
    '**只接查询级**：不提供 HMM 打分、序列检索、MSA、富集分析或批量下载；'
      + '不做 16.5 GB gene→GO 全量缓存，也不把 bulk 文件塞进上下文',
  ],
};
