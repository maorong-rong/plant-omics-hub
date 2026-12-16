# PlantOmics Hub

**让你的 AI 助手查植物基因、比较表达、找到同源基因并下载组学数据。** 保留数据库出处和可用的版本信息，便于在本地继续分析。

Use your AI assistant to retrieve plant genes, expression, orthologs and sequences, with source and release details. This **GitHub source edition** includes local MCP, CLI, a Skill and the DeepSeek Harness plugin. The npm 0.3.1 release only provides the plugin. No global install required.

[发给助手](#agent) · [Build from source](#source-install) · [更新与回退](#updates) · [数据源](#现在支持什么) · [示例网站](site/index.html)

<a id="agent"></a>
## 复制给你的 AI 助手

```text
请把 https://github.com/maorong-rong/plant-omics-hub.git 的 main 源码版接入当前助手。检查 Git、Node.js 20+ 和 npm。在独立用户目录克隆，进入仓库执行 npm ci 和 npm run build。已有安装时先核对仓库和分支，只在干净的 main 上快进更新，保留原有配置，不要覆盖本地修改。不要安装 npm 同名旧版。
如果支持本地 MCP stdio，用 node 的绝对路径启动服务，两个参数依次是 dist/cli.js 的绝对路径和 mcp，保留其他服务并重连。如果只有终端，请用 node 和该脚本的绝对路径直接调用。如果支持 Skill，用 node dist/cli.js skill --path 定位说明。没有本机权限时给我手动步骤。
请先 search thalemine，再 help thalemine_gene，最后用 {"gene":"ABI3"} 实际调用 thalemine_gene。报告拟南芥 ABI3 的基因编号、染色体、来源、实际接入方式及 git rev-parse --short HEAD。无法访问上游时单独说明。
```

<details>
<summary>Copy the English setup prompt</summary>

```text
Connect this assistant to main from https://github.com/maorong-rong/plant-omics-hub.git. Check Git, Node 20+ and npm. Clone to a dedicated directory and run npm ci and npm run build in it. For an existing clone, verify its origin and update a clean main branch by fast-forward only. Preserve my configuration and edits. Use the source build, not the npm release.
For local MCP stdio use the absolute node executable with two arguments, the absolute path to dist/cli.js and mcp. Keep other servers and reconnect. With shell access, use node and the absolute CLI path directly. For a Skill, locate the instructions with node dist/cli.js skill --path. Give manual instructions if you lack local access.
Search for thalemine, inspect thalemine_gene and call it with {"gene":"ABI3"}. Report the gene ID, chromosome, source, connection method and short Git commit. Distinguish a successful build from a successful live query.
```
</details>

<a id="source-install"></a>
## 从源码安装 · Build from source

需要 Git、npm 和 Node.js 20+，推荐 Node.js 22。仅在首次安装时执行克隆。Windows、macOS 和 Linux 均可使用以下命令。

```sh
git clone --branch main https://github.com/maorong-rong/plant-omics-hub.git
cd plant-omics-hub
npm ci
npm run build
node dist/cli.js search thalemine
node dist/cli.js help thalemine_gene
```

**CLI** · 在 Bash 或 PowerShell 中把 JSON 从标准输入传入。前两步只查本地工具目录，下面这一步需要连接上游数据库。

```sh
echo '{"gene":"ABI3"}' | node dist/cli.js call thalemine_gene --args -
```

示例记录来自 ThaleMine（2026-11-24），ABI3 对应 `AT3G24650`、`Chr3`。验证时请查看本次返回的来源。网络超时和空记录需要分别处理。

**Local MCP** · 对于支持本地 stdio 的 Codex、Claude Code、WorkBuddy、Antigravity 等客户端，按各自配置格式加入服务。下方是通用 JSON 示例，替换为本机绝对路径。只接受远程 URL 的客户端需要其他接入方式。

```json
{
  "mcpServers": {
    "plantomics-hub": {
      "command": "node",
      "args": ["/absolute/path/plant-omics-hub/dist/cli.js", "mcp"]
    }
  }
}
```

If your client uses TOML, map the same fields to its server section. Use an absolute Node path if needed. Reconnect the server and check for `search`, `help` and `call`. Desktop clients may need a restart.

**Skill** · 执行 `node dist/cli.js skill --path` 找到 [SKILL.md](skill/plantomics-hub/SKILL.md)。按助手规范加载并指明源码目录。Skill 提供工具使用说明，仍需 CLI 或 MCP 执行权限。

**DeepSeek Harness** · 仅使用原生插件时，在构建后运行 `npm pack`，通过相应配置的本地插件管理器导入生成的 tgz 并重启。桌面配置由桌面客户端管理。若不支持本地插件包，请使用终端或本地 MCP。不要为同一会话重复注册工具。

<a id="updates"></a>
## 更新与回退 · Updates

源码不会自行升级。让助手在新会话开始时检查更新，或在源码目录执行以下步骤。先确认远端是本公仓、当前分支为 `main`、工作区干净，并记录旧提交。发现本地改动或分叉时先停下。

```sh
git remote get-url origin
git status --short --branch
git rev-parse HEAD
git fetch origin main
git log --oneline HEAD..origin/main
```

确认需要升级后逐步执行，任一步失败即停止。对持续运行的服务，建议在第二个目录先验收新版本，通过后切换路径，保留原目录以便回退。

```sh
git pull --ff-only origin main
npm ci
npm run build
node dist/cli.js search plantomicsdb
git rev-parse --short HEAD
```

Restart MCP after rebuilding. Reinstall separately packaged plugins and refresh any copied Skill. Re-run the live example. For reproducibility, record the Git SHA alongside the upstream release and parameters. Use a separate checkout of the saved SHA to reproduce an older run.

**数据变化与软件更新** · `plantomicsdb_overview` 会请求上游库存和最新变更摘要。上游新增数据可通过现有接口查询，新增适配器和工具需要更新本地源码。PlantOmicsDB 默认使用 HTTP，仅查询公开信息。可通过 `PLANTOMICSDB_API_BASE` 指向已验证的服务端点。各数据源的许可和引用要求分别适用。

<details>
<summary>查看全部数据源、功能范围与限制 · Source coverage</summary>


## 现在支持什么

| 源 | 等级 | 覆盖 | 工具数 | 鉴权 |
|---|---|---|---|---|
| **小麦多组学平台（WheatOmics）**（山东农业大学） | T1 | 本仓已封装：小麦族基因、表达、文献、注释ID换算、跨物种同源（wheat/rice/arabidopsis，不区分直系旁系）、OrthoFinder 直系同源组（106 装配；summary/members/tree/alignment，树与比对按 max_genes 挡大组；不补 P-05 全基因组锚点表）、共线（区间/单基因；默认表按 01G 编号）、蛋白互作（PPI_poppin/PPI_result）与调控区汇总、GO/KEGG 富集（POST）、变异数据集目录与区间查变异（不含按变异 ID 查）、按基因取序列（本地分块）、按 Pfam 编号查注释；不代表网站全部模块已接入 | 16 | 无 |
| **草莓及相关病原数据平台（Strawberry）**（海南大学） | T1 | 草莓及相关病原：目录和精确基因注释；表达仅已证实草莓数据集、TF仅Fragaria、共线仅已证实装配 | 5 | 无 |
| **基因组仓库（GWH）**（NGDC） | T1 | 精确基因组/组装、项目/样本元数据；物种示例非穷尽，不提供物种搜索 | 2 | 无 |
| **内参基因数据库（ICG）**（NGDC） | T1 | 物种目录及研究验证的内参基因/引物；不提供名称搜索，不作通用推荐 | 2 | 无 |
| **水稻信息平台（IC4R）**（NGDC） | T1 | 仅粳稻（japonica）单物种：基因、功能注释、circRNA、lncRNA、ID 映射、按染色体分页列 locus，以及官方整文件导入（蛋白 80,038 条 / GFF 444,847 exon / CDS 80,038 条，落本地缓存）；文档为 2018 版，不能按基因名/性状/区间检索 | 7 | 无 |
| **禾本科比较基因组（Gramene）** | T1 | 全文检索、基因、差异表达、分类单元；实测物种只有 Oryza sativa / Indica Group，不声称覆盖禾本科；按 ID 或全文查，不按名称精确匹配 | 4 | 无 |
| **甘蔗多组学数据库（SCOD）**（NGDC） | T2 | 甘蔗（Saccharum spontaneum）及相关材料：基因组目录、按区间查基因（服务端分页）；区间需**包住整条基因**才返回，0 条不代表该位置没有基因；不是主粮 | 2 | 无 |
| **植物基因组数据库（Ensembl Plants）**（EMBL-EBI） | T1 | 共享 REST：**只开拟南芥、水稻、小麦、玉米四个物种**（响应侧再核 `species`，同 host 也服务脊椎动物）；按符号/ID 查基因、取序列（本批仅 `genomic`）、外部 ID 映射、同源（按目标物种裁剪；目标物种目前只开放拟南芥，G5 实测方向：水稻→拟南芥）；另加**参考蛋白整文件出口**（release 57 的拟南芥 TAIR10 / 水稻 IRGSP-1.0，落本地缓存、只回 manifest）；**查无是 HTTP 400 而非 404**，批量 `POST /lookup/id` 本批未接 | 5 | 无 |
| **蛋白互作数据库（STRING）**（EMBL） | T1 | 实测拟南芥（3702）与水稻（39947 / 4530）：标识符解析成 STRING ID、按 ID 取互作伙伴（含 score）；**不传 species 时上游会跨物种乱解析，本仓强制必填**；未接 `/api/json/interactions`（只处理单标识符单物种） | 2 | 无 |
| **蛋白知识库（UniProt）** | T1 | 蛋白条目：按 ``organism_id``（只开 3702 拟南芥 / 4565 小麦 / 39947 水稻 / 4577 玉米四个已实测物种）+ ``gene``/``accession`` 检索，或按精确 accession 取单条；**不返回序列本体、不做比对、不接 POST 的 ``idmapping``、不分页**；同基因常多条 reviewed/unreviewed，不替用户挑一条；上游 404 = 没有此条目，不是源坏了 | 2 | 无 |
| **蛋白域模型库（InterPro/Pfam）**（EMBL-EBI） | T1 | **参考数据集源（第 11 源）**：按 Pfam accession（`PF00319` / `PF00319.25`）取 HMM 域模型正文，返回规范化 accession、InterPro 版本（`interpro-version` 响应头）、md5/sha256 与取数时间并落本地缓存；HMM 正文在 `structuredContent.hmm`。**不提供物种组学数据**，一次一条、不批量、不按物种查询 | 1 | 无 |
| **小麦泛参考基因组（WheatPanRef，中国农业大学）** | T2 | 小麦泛参考 v1.3：39 个基因组的基因 ID 同行映射（mapped/unmapped/not_found 三态，带 `built_at`/`source_sha256` 版本锚）；41 个组装 ↔ WheatPanRef **单跳**坐标转换（1-based closed，区间 ≤1 Mb；`mappings` 不含输入子区间，不能算覆盖率）；GFF3（38.6 MB，默认）与两个参考 FASTA（5.47/4.30 GB，需显式指定）的异步下载（curl 断点续传 + MD5，不阻塞 A 组查询；站点未找到 licence/terms 声明） | 3 | 无 |
| **表达图谱（Expression Atlas）** | T1 | 第 13 源。只实测小麦（18 个实验）：实验检索（accession / assay 数 / 分组×重复）、按实验下载 raw counts（sample-level，30 个样本列）或 TPM/FPKM（**assay-group 级 g1…g7，不是 per-sample**）到本地并写 manifest、按 `configuration.xml` 给出 assay→group/生物学重复/技术重复。**raw counts 与 TPM/FPKM 可能不是同一套 ID**（E-MTAB-2137：raw counts=TGACv1；heatmap=IWGSC 02G；TPM 首列混合），不能按行直接对齐；目录的 `species` 参数被上游忽略，本仓本地过滤并缓存；不做差异表达/共表达/变异 | 3 | 无 |
| **邱园生命之树（Kew Tree of Life / PAFTOL）** | T2 | 第 14 源。release 4.0：树目录（species/family/order + 353 个基因树）、整树取回落盘 + 摘要（tips/物种/order/family/支持值，可选 `contains` 在 tip 标签里定位；Newick 正文不进上下文）、release/许可/署名注释（CC BY 4.0；Baker et al. 2022）、基因树 ↔ 物种树按**完整 tip 标签**对齐（matched / gene_only / species_only）。tip 是 `Order_Family_Genus_Species_Sequence_ID`，**Sequence_ID 不是 taxon ID**；基因 ID 是 Angiosperms353 泛物种基因概念，**不是物种基因模型 ID**；无序列/比对/分歧时间/子树裁剪/Newick 导出。只实测六种作物（小麦/水稻/玉米/拟南芥/甘蔗/节节麦）在物种树里出现 | 4 | 无 |
| **植物通路数据库（Plant Reactome）**（Gramene） | T1 | 第 15 源。Version 24（Gramene r68，2025-04）：145 物种目录（release 页写 139，两个口径都记）、top-level 与关键词通路检索、单通路层级/直接子事件/参与者基因（明细落盘 + sha256/许可/版本 manifest）、水稻基因 ID 反查通路。**只有水稻是 curated，其余物种是 orthology projected（isInferred=true），投影不当实验证据**；gene 反查只实测水稻 UniProt/RAP-DB/MSU/基因名，其他物种需实体 stId；不计算富集/差异表达。数据 CC BY 4.0（署名 + 版本 + 访问日期） | 4 | 无 |
| **转录因子结合矩阵库（JASPAR）** | T1 | 第 16 源。植物组 TF 结合矩阵（PFM/PWM）：按物种 / TF 名 / class / family 检索（分页 + 总数，可选当页补家族/物种/长度）、单矩阵详情（PFM 落盘 + IUPAC 共识 + class/family/物种/PubMed/版本）、按 class/family 列有矩阵的 TF 成员。**motif ≠ 调控关系**：JASPAR 不是「某 TF 调控某基因」的实测关系，也没有靶基因预测/调控网络/序列扫描；矩阵按 TF 名组织、**不带物种基因模型 ID**（TraesCS…/Os…/AT…），本仓不做隐式映射。植物组 1,745 条矩阵（含历史版本）/ 1,100 条最新版本，实测 26 个物种有矩阵，**不按总数暗示覆盖全部植物**；release 11（2026），CC BY 4.0 | 3 | 无 |
| **蛋白结构预测库（AlphaFold DB）**（Google DeepMind + EMBL-EBI） | T1 | 第 17 源。按 UniProt accession（或模型 ID `AF-<accession>-F<n>`）取**预测**结构：模型版本/覆盖区间/平均 pLDDT、逐残基 pLDDT 的窗口分段与低置信区段、PDB/mmCIF 落盘（sha256 + manifest，单文件默认/最大 100 MB）。**预测 ≠ 实验结构**（没有 PDB ID/分辨率）；pLDDT 是模型置信度，不是结构正确性；fragment 不是全长；只接受 accession/模型 ID，基因名与 isoform 不接受；没有 UniProt 条目 ≠ 无结构；数据 CC BY 4.0（署名 + 保留模型版本） | 3 | 无 |
| **基因本体注释服务（QuickGO，EMBL-EBI）** | T1 | 第 18 源。跨物种 GO 注释：按 UniProt `geneProductId` / NCBI `taxonId`（可再按 `goId`、`qualifier`）查注释，逐条保留 evidence code（含 ECO）、qualifier、aspect、reference、taxon、assignedBy；按 GO term 取定义/直接父级/直接子级/obsolete 与 replacements；按 GO term + taxon 列被注释的基因产物并汇总本页证据码。**GO 注释 ≠ 富集**（没有背景集/超几何/BH/p 值）；**IEA 是电子推断，不是实验证据**；qualifier（含 `NOT`/`contributes_to`）原样保留；geneProductId 只认 UniProt accession，不做隐式跨库映射；无效 GO id 是 200 + 空 results，不写成 term 不存在。实测拟南芥 3702 / 水稻 39947 / 小麦 4565 / 玉米 4577；GO release 2026-11-21；数据 CC BY 4.0（署名 + release + 访问日期） | 3 | 无 |
| **植物生物学分析资源（BAR）**（多伦多大学） | T1 | 第 19 源。官方 Swagger 2.0（`/api/`）：Gaia 别名检索、14 个物种的 eFP 表达数据集目录、单数据集表达值（25–141 样本/基因；**值是数据集内处理后信号，不是 raw counts**，跨数据集/物种不可直接比较）、水稻互作（无证据类型/文献字段）、水稻 `predicted_location`；拟南芥文献互作（AIV legacy CGI，reference+MI）与 SUBA4 定位（experimental/predicted flags）。**网页 eFP CGI 有 CAPTCHA，本仓不使用、不绕过**；互作/定位 JSON 端点只实测水稻，拟南芥走 AIV legacy CGI（不在 OpenAPI）；不返回 PDI、不做跨物种标准化矩阵/差异表达。数据 CC BY 4.0（BAR Open Data Policy；SUBA 引用 Hooper et al. 2017） | 5 | 无 |
| **直系同源组数据库（OrthoDB）** | T1 | 第 20 源。v13 查询级：跨物种直系同源组（OG）搜索（关键词/基因 ID/物种；Viridiplantae 用 `level=33090`）、单 OG 注释 + 成员 + 物种分布（完整成员 TSV 落盘，正文只给摘要）、Viridiplantae 物种目录与版本（当前 v13.0 / 旧版 v12.2）。**只查询级**：整包下载 403，不提供全库镜像或批量下载；**OG ≠ 基因家族/结构域家族**；OG ID 是 `<cluster>at<taxid>`，v12/v13 不保证继承，EOG 旧编号不映射；只核了小麦/水稻/玉米/拟南芥四种作物。许可 CC BY 4.0（Kuznetsov et al. 2023） | 3 | 无 |
| **植物本体与注释库（Planteome）** | T1 | 第 21 源。PO/TO/GO 等本体术语：按关键词检索（可限定本体 idspace）+ 单术语定义/同义名/obsolete/replaced_by/直接父子（来自 topology 边）/外部数据库 xref；以及 gene/QTL ↔ 本体术语的**注释汇总**（按术语给总数与按物种计数，或按实体名查注释记录）。官方 `/api/*` 每次只回 10 条、无 numFound；总数与按物种计数走同一浏览器的 `/solr/select`。**本体术语与注释关联都不是表达量**；xref 不是 term↔term 等价映射；不提供 OBO/OWL 整文件下载或子树裁剪；注释只逐项核了五个物种有数据（水稻/玉米/高粱/燕麦/大麦；facet 另见 Cenchrus americanus） | 3 | 无 |
| **生命科学文献库（Europe PMC）** | T1 | 第 22 源。文献检索（题录 + 逐条 `license`/`isOpenAccess`）、按 PMID/PMCID/DOI 取单条元数据与摘要、引用/被引与参考文献计数+列表。**只做检索/元数据，不下载、不返回全文，不做事实断言**；`license` 与 `isOpenAccess` 逐条原样透传，CC BY-NC-SA 等非商用许可不得写成整库 CC BY（站点 terms 本机 403，EMBL-EBI Terms 只承诺不额外限制，按 B 档逐条许可接入）；0 条是 HTTP 200 + `hitCount=0`，不写「不存在」；摘要截断、是否可再分发由使用者按逐条许可判断；不按物种覆盖承诺 | 3 | 无 |
| **植物基因组与基因结构库（Phytozome）**（JGI） | T2 | 第 23 源。JGI 植物基因组文件目录：按关键词检索 genome、单 genome 的注释/组装版本与文件类型计数、GFF3/CDS/蛋白/基因组 FASTA 的下载路径与上游文件状态（`RESTORED` / `BACKUP_COMPLETE`）。**自有 BioMart/PhytoMine 2026-11-23 停服**（89,418 B 维护页，无恢复时间表），改走 JGI Data Portal 目录；**只返回目录与路径，不下载、不解析 GFF3、不做基因级/区间/序列查询**；`genome_id` 是 JGI `phytozome_genome_id`（如 323），不是 NCBI taxid；非 RESTORED 不是文件缺失；数据使用状态按 JGI Data Policy（Unrestricted 才可自由再分发） | 3 | 无 |
| **蛋白家族分类系统（PANTHER）** | T1 | 第 24 源。基因→家族/亚家族（`geneinfo`；`unmapped_list` 是未映射，不等于基因不存在）；家族→成员（`treeinfo`，`taxonFltr` 可把 7 MB 收到约 70 KB）；家族→GO/蛋白分类（本地缓存的 PAINT 祖先节点注释，按 family 字节区间索引，缓存未就位明确报错）。**官网 HTML 是 Cloudflare 403，不是缺 UA**；REST `/services/oai/pantherdb/*` 与静态 `data.pantherdb.org` 可达。**GO 证据码按 PAINT 方法统一标 IBA，文件不逐行给证据码；不是实验验证的基因家族**。数据层许可**未核实**，只按本地研究用途缓存、不再分发；不接 HMM 打分/MSA/富集/16.5 GB gene→GO bulk | 3 | 无 |
| **蛋白结构数据库（PDBe，EMBL-EBI）** | T1 | 第 25 源。实验解析的 PDB 结构：按关键词/物种拉丁名/UniProt accession 检索条目（可按实验方法与最高分辨率过滤；按 `pdb_id` 分组去重并同时报实体文档数）、单条目摘要 + 实验（分辨率 / R-work / R-free / 空间群 /实体组分 / 生物学组装 / 沉积·发布·修订日期）、UniProt canonical accession → 实验结构映射（链、方法、分辨率、coverage、残基区间）。**实验结构 ≠ AlphaFold 预测结构**；分辨率缺失（NMR/部分 cryo-EM）写「未给」不是 0；coverage 是序列覆盖比例、不是结构质量；检索 `numFound` 按链计，条目数取 `group.ngroups`；404 的「路由不存在」与「该 ID 无数据」分开报；只做查询级、不下载 PDB/mmCIF 坐标文件；许可 EMBL-EBI Terms（B 档，需署名），PDBe 页面未读到 CC0；物种只写实测到条目的拟南芥/水稻/小麦/玉米（2,852 / 114 / 118 / 287 条） | 3 | 无 |
| **功能富集与基因转换（g:Profiler）** | T1 | 第 26 源。g:GOSt 富集（默认 GO:BP，可换 GO:MF/CC、KEGG、REAC、WP 等；返回 p 值、term 大小、交集、背景与上游校正后阈值；gSCS/bonferroni/fdr）、g:Convert 基因 ID 转换（target 命名空间，一个输入可多行，`None`=本次未转换）、g:Orth 跨物种直系同源映射（`N/A`=本次未给出映射）。**富集是统计结果，不是因果**；分析端点只接受 POST JSON；默认只查 GO:BP，避免不传 sources 时带上 KEGG/TRANSFAC 等底层源；不下载 GMT/注释整包。许可：g:Profiler ToS 允许下载/发布/共享/复用结果，需引用 g:Profiler 并遵守底层数据源条款（KEGG/TRANSFAC 商业再分发另核）；只实测六种作物（拟南芥/水稻/玉米/小麦/高粱/大麦） | 3 | 无 |
| **植物代谢通路数据库（PlantCyc / PMN）** | T2 | 第 27 源。当前 release `PMN17_December2025`（文件日期 `20261021`）：database 目录（581 个 `*_pathways` 文件，不等于 581 个物种）、通路检索（名称/ID 关键词，聚合反应/EC/蛋白/基因数）、单通路明细（reaction/EC/protein/gene 行 + 落盘 manifest）。**只做查询级**：不碰需要 license agreement form 的 Complete Databases 整库包，一次只取被查询 database 的 tab 文件（目录登记最大 14.9 MB）并缓存；`ftp.plantcyc.org` 证书 2026-11-22 过期，工具走同一 bucket 的 GCS 后端；`pmn.plantcyc.org` 是 Incapsula 拦截页。通路表不含化合物；pathway/gene ID 是 Pathway Tools frame ID，不做 KEGG/Plant Reactome 映射。许可 **PMN Open Database License**（royalty-free，可改可再分发，需署名） | 3 | 无 |
| **拟南芥 GWAS 关联库（AraGWAS Catalog）** | T1 | 第 28 源。拟南芥单物种：关键词搜 study / 表型 / AGI 基因；单 study 的阈值、样本量、DOI + top associations（permutation/Bonferroni/不过滤，可按 chr / MAF / 注释类型过滤）；单 AGI 基因的注释摘要 + 基因区关联。**GWAS 关联是统计关联，不是因果**；`score` 是 -log10(p)，阈值按 study 各自算；不返回原始基因型/表型值/序列，不整包下载/不再分发；数据条目没有单独数据许可（代码 MIT、2020 论文 CC BY 4.0） | 3 | 无 |
| **序列相似性比对（NCBI BLAST）** | T1 | 第 29 源。查询级序列相似性比对：提交（blastn/blastp/blastx/tblastn/tblastx，单条 FASTA/accession/纯序列 ≤1000 残基）、查 RID 状态、取比对结果（accession/描述/bitscore/E 值/一致性）。**异步 + 严格限流**（NCBI 要求请求间隔 ≥10 秒、同一 RID 轮询 ≥60 秒，>100 次/24h 进慢队列或被封），工具不自动轮询、不批量、不下载数据库；**默认 taxid=33090（Viridiplantae）只搜植物**，`taxid=0` 才全库；**相似性命中 ≠ 直系/旁系同源判定**；RID 过期 `Status=UNKNOWN` 按 AMBIGUOUS_NO_DATA 呈现（不是「没有命中」）；库内序列来自 GenBank/RefSeq 等贡献数据，NCBI 网页 public domain 不覆盖整库再分发（B 档） | 3 | 无 |
| **拟南芥整合数据仓库（ThaleMine）**（多伦多大学 BAR） | T1 | 第 30 源。拟南芥单物种：AGI / 精确 symbol 的 TAIR 基因注释（名称、短描述、curator summary、别名、染色体、长度）、BioGRID/IntAct **策展互作**（同时覆盖 participant1/participant2 两个方向；伙伴、数据集、检测方法、关系、PubMed）、NCBI **GeneRIF** 功能语句（按更新时间倒序 + PubMed）。**v35 model 没有表达量 class**（无 Expression/MicroArrayAtlas），主页 “gene expression” 指向 BAR eFP（已接入的 `bar` 源），本源不返回表达量；互作是策展条目、不是 STRING 置信网络，也不是实验验证/预测二选一；不返回 PDI。许可 **B 档**：BAR 站点级 Open Data Policy 为 CC BY 4.0，但 ThaleMine 自身无独立许可页、`DataSet.licence` 逐数据集混合（BioGRID=MIT、IntAct=Apache-2.0、GO/UniProt/PSI=CC BY 4.0、Panther=GPL；TAIR/NCBI/InterPro 为 null）；只做查询级元数据/注释，不整包下载 | 3 | 无 |
| **玉米遗传学与基因组学数据库（MaizeGDB）** | T2 | 第 31 源。官方静态批量面 `download.maizegdb.org`（主站 / `/api` / MaizeMine / qTeller 均 Cloudflare 403）：B73 NAM v5 基因模型结构/位置（主 GFF + 非编码 GFF）、locus 关联、Walley et al. 2016 B73 **v4** FPKM 表达（23 个组织/条件）。**表达不是 v5 自产；FPKM 不是 raw counts/TPM；v4↔v5 经 locus 映射，一对多不自动合并/平均**；locus 是 MaizeGDB 关联单位，不是跨库通用基因 ID；许可 terms/data policy 页 403、**未核实**，本地索引只研究用、不再分发；不接序列/变异/表型/qTeller 网页抓取 | 3 | 无 |
| **1001 Genomes（拟南芥自然变异，MPI）** | T2 | 第 32 源。拟南芥 1,135 个 accession 的自然变异：按染色体区间或 TAIR10 基因 ID 查 imputed SNP（10,709,949 位点 × 1,135 accession；返回 value=1 计数/频率）、按生态型名/admixture group/collector/测序方取 accession 集合、按 ID/名称取单条元数据。**三个工具都读本地索引**（矩阵 332 MB + accession 表 + TAIR10 GFF3，落 `~/.cache/plantomics/downloads/1001g/`，不入仓）；矩阵是 0/1 二值，**不含 REF/ALT、indel/SV、表达或表型**；基因坐标来自 Ensembl Plants release 57，不是 1001G 发布物。**MPI Data Usage Policy 要求未经许可不得再分发/重打包**：只本地研究用，不做镜像/转售；**与 AraGWAS 不是互相独立证据** | 3 | 无 |
| **植物多组学数据库（plantomicsdb）** | T2 | 第 33 源。实时目录、样本、组装与基因注释、bulk 表达、变异面板及已建索引的单细胞图谱。默认 HTTP 明文，仅查公开数据。 | 8 | 无 |
<!-- counts:begin -->
> **当前源码口径：33 源、125 工具（含 2 个元工具）；插件默认 static3 暴露 3 个元工具（search / help / call），`--mode default` 回退时进程内注册全部 125 个工具。** 本块由 `npm run counts -- --write` 从 `dist/` 实测生成，勿手改；已发布包能装到什么另见 `npm run counts -- --published`（两者可以不同，发布滞后不是索引写错）。
<!-- counts:end -->

</details>

## License

[MIT](LICENSE) · Upstream data remains subject to each provider’s terms.
