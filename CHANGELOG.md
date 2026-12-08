# CHANGELOG

格式照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号用语义化版本。
**破坏性变更（工具改名、必填参数变化）必须在本文件显式标 ⚠️**。

## [Unreleased]

## [0.3.1] — 2026-12-08（源码版本；未发布）

### ⚠️ 破坏性变更：统一插件版，MCP 出口与服务层整体移除

- **一个 npm 包 = 一个 DSH 插件 = 全部能力**：`src/dsh/index.ts` 改为 `inject = ['tools']`，在插件进程内直接注册工具；不再有远程 MCP / Streamable HTTP 服务、stdio bin 或按需展开会话。
- **默认内核 `static3`**：进程内注册 `search` / `help` / `call` 三个元工具，覆盖注册表全部 117 个工具；无 FUSE、无子进程、无原生编译，Windows / macOS / Linux 同一份包。
- **回退开关**：`PLANTOMICS_TOOL_MODE=default` 或 `--mode default` 在同一插件进程内注册全部 117 个工具（含 `hub_find_sources` / `hub_status`），不依赖任何 HTTP。
- **删除**：`src/mcp/**`、`src/service/**`、`src/on-demand/**`、两个 MCP bin、`./mcp` export、`@modelcontextprotocol/sdk` 依赖、`PLANTOMICS_HUB_URL` / `PLANTOMICS_HUB_TOKEN`、`scripts/start-service.ps1` 与服务侧检查脚本。
- **计数锚点迁移**：`SERVICE_REVISION=32`、32 源 / 117 工具与预算常量搬到 `src/core/`；`SERVICE_REVISION` 的值不变。
- **升级方式**：`dsh plugin --profile <name> add plantomics-hub@0.3.1`，装完重启宿主；旧 MCP 入口与 `plant-omics-mcp` bin 不再可用。
- **发布通道**：恢复 `.github/workflows/publish-npm.yml`（`v*` tag 触发 `npm publish --provenance`）；本 PR 不执行发布，也不改 `market/index.json`。
- 包版本 `0.3.0` → `0.3.1`（`package-version.ts` 单一来源同步）。

## [0.3.0] — 2026-11-28（源码版本；未发布）

### 新增：七源合一（第 26–32 源）+ 21 个工具，一次推到 32 源 117 工具（此前的变更）

把 7 个已开单源 PR按序合进集成分支 `agent/batch-7-32sources`，
冲突只在集成分支解一次，计数只在这里对齐一次：**源 25 → 32、工具 96 → 117**
（源工具 94 → 115 + 2 个 `hub_*` 元工具），`SERVICE_REVISION 25 → 32`。七个原子 PR 合并后由作者关闭。
工具实现、契约、fixture、单测按各自分支原样保留；本单只做「合并 + 计数 + 文档」。

- **第 26 源 `gprofiler`**（T1，University of Tartu / ELIXIR Estonia）：
  `gprofiler_enrich`（g:GOSt 富集，默认 GO:BP / gSCS / 0.05；富集是统计结果不是因果）、
  `gprofiler_convert`（g:Convert 命名空间转换；`converted=None` 只表示本次未转换）、
  `gprofiler_orth`（g:Orth 同源映射；`N/A` 不代表没有同源基因）。三个分析端点只接受 POST JSON，
  走 `POST_ENDPOINTS` 精确白名单；ToS 允许复用结果，但 KEGG/TRANSFAC 等底层源商业再分发另行核对。
- **第 27 源 `plantcyc`**（T2，PMN 文件服务）：`plantcyc_databases` / `plantcyc_pathways` /
  `plantcyc_pathway` 三个查询级工具，只读单列 tab 分隔 dump；release `PMN17_December2025`（文件日期 `20261021`）；
  PMN Open Database License，整库包需注册、不碰。
- **第 28 源 `aragwas`**（T1，AraGWAS Catalog）：`aragwas_search` / `aragwas_study_associations` /
  `aragwas_gene_associations`；拟南芥单物种，关联是统计关联不是因果；API build 3（2024-02-29）。
- **第 29 源 `ncbiblast`**（T1，NCBI Common URL API）：`ncbiblast_submit` / `ncbiblast_status` /
  `ncbiblast_results`；异步 + 严格限流（轮询 ≥60 s、间隔 ≥10 s），默认 `taxid=33090` 只搜植物；
  相似性命中 ≠ 同源判定，RID 过期 `UNKNOWN` 不是「没有命中」。
- **第 30 源 `thalemine`**（T1，BAR / 多伦多大学，InterMine 5.1）：`thalemine_gene` /
  `thalemine_interactions`（BioGRID/IntAct 策展互作）/ `thalemine_generif`；v35 无表达量 class；
  许可 B 档（站点 CC BY 4.0 + 逐数据集混合）。
- **第 31 源 `maizegdb`**（T2，官方静态批量面）：`maizegdb_gene` / `maizegdb_expression` /
  `maizegdb_locus`；主站 `/api`/MaizeMine/qTeller 均 Cloudflare 403，不绕过；走批量文件 + 本地索引
  （`npm run maizegdb:index`），表达是 Walley 2016 **v4** FPKM；许可页 403、未核实。
- **第 32 源 `onekg`**（T2，MPI 1001 Genomes）：`onekg_variants` / `onekg_accessions` /
  `onekg_accession` 三个查询级工具，读本地索引（332 MB imputed SNP 矩阵 / 1,135 accession 表 / TAIR10 GFF3）；
  MPI Data Usage Policy 要求未经许可不得再分发，只本地研究使用。
- 计数统一：`src/service/version.ts`（32 源 / 117 工具 / `SERVICE_REVISION 32`，沿革链 23/24/25 保留）、
  README 计数块与逐源表、`docs/源登记表.md`（32 行 + 7 段说明）、`test/mcp.test.ts`、
  `test/registry.test.ts`（32 源有序清单）、`test/retrieval-stage2.test.ts`（32/117）等；
  `/catalog` 服务词表新增 `enrichment`（g:Profiler）。
- **hub_status 4 KB 预算口径收敛为一份**：七分支各自对 `status.ts` 做了不同改法（物种列截断 3 或 2、
  displayName 短标签、表格优先截断）。合并后统一取「**先保证表头 + 全部源行完整，再按剩余预算追加
  意图覆盖 / 缺口 / 元工具等可选段**」这一版（物种列 2 个 + displayName >18 字压成短标签），
  并保留 `raw.sourceList` 的完整物种与全名；RETR-09 截断测试仍用超长 displayName 触发，
  `>24 源短标签` 与「物种超 2 个只展示前 2 个」两条断言按最终口径校准。
- 题池：`docs/retrieval-tuning-2026-11-22/pending-new-source-questions.tsv` 追加 7 源 × 5 题
  （GPF/PCYC/AGW/NBL/THM/MGD/OKG，共 35 行），已有行不动；frozen manifest 记录合并后的池状态。
- 未改任何工具实现、检索层阈值或 `CONFIG` 类数值口径。

### 新增：第 25 源 PDBe（实验解析的蛋白结构条目）+ 3 个工具（93 → 96）

- 新增源 `pdbe`（T1，EMBL-EBI 的 PDBe）：REST API（`/api/pdb/entry/*`、`/api/mappings/best_structures/*`）
  与 Solr 检索 `/search/pdb/select`。本单排队期间 main 已到 24 源/93 工具（PANTHER 合并），按最新 main 顺延：
  源 **24 → 25**、工具 **93 → 96**（源工具 91 → 94 + 2 元工具），`SERVICE_REVISION 24 → 25`。
- `pdbe_search_structures`：按关键词 / 物种拉丁名 / UniProt accession 检索**实验解析**的 PDB 条目，可加实验方法与
  最高分辨率过滤。Solr 的 `numFound` 按实体（链）计（拟南芥 4,906），工具固定 `group=true&group.field=pdb_id`
  并报去重条目数（2,852）；两个数不混用。
- `pdbe_entry_details`：按 4 字符 PDB ID 取 `summary` + `experiment`：标题、实验方法、分辨率、R-work/R-free、
  空间群与测定方法、沉积/发布/修订日期、作者、实体组分、生物学组装。NMR/部分 cryo-EM 无分辨率时写「未给」。
- `pdbe_uniprot_structures`：canonical UniProt accession → `best_structures` 链级映射（PDB ID/链/方法/分辨率/
  序列覆盖比例/残基区间/tax_id）；coverage 是序列覆盖比例，不是结构质量或置信度。
- 与 AlphaFold 的差异写进 manifest/README：AlphaFold 是**计算预测**（无 PDB ID/分辨率/实验方法，只有 pLDDT），
  PDBe 是**实验解析**（X-ray/cryo-EM/NMR + 分辨率/R-free/配体/文献）；两库按 UniProt accession 可对上，
  不能互相替代、不能把预测模型写成实验结果。
- 404 口径：路由不存在是 `{"detail":"Not Found"}`（22 B）；该 ID 无数据是
  `{"message":"Requested endpoint does not contain any data"}`（58 B），只把后者登记为 `NO_DATA_CONFIRMED`。
- 许可：**EMBL-EBI Terms of Use（B 档，需署名）**；PDBe `/about` 与 `/pdbe-rest-api` 页均未读到 CC0，不声称可再分发。
- 只做查询级元数据，不下载 PDB/mmCIF 坐标文件。
- **hub_status 4 KB 容量修复（被迫、与源无关）**：25 源时旧格式正文 4,601 B，超出 4 KB 上限 505 B，
  末尾源行会被截掉（违反「所有源都列在表里」的契约）。改为 budget-aware：整表放得下时保持原格式，
  放不下时只把「物种」列收成「N 种（见 raw.sourceList）」，保证每个源行（含语义与工具数）完整；
  `raw.sourceList` 仍给完整物种名单。没有改任何源的工具、计数口径或检索匹配逻辑。

### 新增：第 24 源 PANTHER（家族/亚家族分类 + GO）+ 3 个工具（90 → 93）

- 新增源 `panther`（T1，PANTHER）：基因→家族/亚家族（`geneinfo`）、家族→成员（`treeinfo`，
  `taxonFltr` 收窄）、家族→GO/蛋白分类（本地 PAINT 缓存）三个查询工具。2026-11-24 rebase 到最新 main（Europe PMC、Phytozome 已合入，23 源/90 工具）；
  本单是**第 24 源**，注册表 **23→24 源、90→93 工具**，`SERVICE_REVISION 24`。
- `panther_classify`：基因 ID + taxon ID → family_id / sf_id / 名称 / 映射记录 / GO 术语数；
  `unmapped_list` 是未映射，不等于基因不存在；一次最多 10 个基因。
- `panther_family`：PTHR 家族 → 成员叶节点（基因符号、物种、基因 ID、定义、亚家族）；
  `organism` 作为 `taxonFltr` 把 PTHR31989 的 7.03 MB 树收到 70 KB；treeinfo 不带家族名。
- `panther_go`：PTHR 家族 → GO 注释（GO ID、节点计数、亚家族分布、蛋白分类）；`subfamily` 可只看一个 SF。
  **证据码按 PAINT 方法统一标 IBA**，正文写明家族注释文件不逐行给证据码；不是实验验证的基因家族。
- 可达性：官网 HTML（首页 / about.jsp / downloads / family.do）是 **Cloudflare 403**，Chrome / curl /
  Googlebot 三种 UA 都 403，**不是缺 UA**；REST `/services/oai/pantherdb/*` 与静态 `data.pantherdb.org`
  可达。`supportedgenomes` 200 / 32,016 B、`geneinfo` 200 / 1,907 B、`treeinfo` 200 / 7,031,655 B
  （`taxonFltr=3702` 70,128 B）、`ortholog/matchortho` 200 / 185 B。round1 的
  familymember/family/members/family/gene 是 404，可用的是 geneinfo/treeinfo/ortholog/matchortho。
- 许可：官网 about/downloads 403，**当前数据层许可未核实**；旧 README 只有 HMM 的 GPL v2/InterPro 字样，
  按「代码 GPL 不能代替数据许可」不外推到 family/GO。本项目只按**本地研究用途缓存、不再分发**，
  不写成已获再分发许可。
- 缓存：家族 GO 来自 `PAINT_TreeGrafter_Annotations_TOTAL.txt.gz`（23,980,614 B / sha256
  `03ad195b…bf3f` / 解压 283,120,583 B / 3,564,945 行 / 15,683 family），走 `src/download` 落
  `~/.cache/plantomics/downloads/panther/<日期>/`，由 `npm run panther:index` 建 family 字节区间索引；
  **不入仓、不入 git、不进上下文**。缓存未就位时 `panther_go` 明确报错并给下载/建索引命令，不返回空结果。
- 题池：`docs/retrieval-tuning-2026-11-22/pending-new-source-questions.tsv` 追加 PTN-Q01…Q05
  （3 可答 + 2 拒答）。

### 新增：第 21 源 Planteome（植物本体与注释）+ 3 个工具（81 → 84）

- 新增源 `planteome`（T1，Planteome）：官方 `https://planteome.org/web_services` 文档化四条 JSON API
  （`/api/search/ontology`、`/api/entity/terms`、`/api/search/annotation`、`/api/entity/bioentity`）；
  官方 API 每次只回 10 条、不返回 numFound/facet，工具对“总数/按物种计数”改读同一浏览器的 GOlr 后端
  `/solr/select`（JSON 正文，content-type 为 `text/plain`）。源 20 → 21，工具 81 → 84（源工具 79 → 82 + 2 元工具）。
- `planteome_terms`：按关键词检索 PO/TO/GO 等本体术语，可限定 `ontology` idspace；返回 term ID、名称、定义摘要、
  是否 obsolete。obsolete 术语原样标出，不静默丢弃。
- `planteome_term`：按 accession 取单术语：定义与来源、同义名、obsolete/replaced_by、直接父/子（来自 topology 边，
  **不是** is_a/part_of 闭包）、外部数据库 xref（不是 term↔term 等价映射）。
- `planteome_annotations`：gene/QTL ↔ 本体术语的注释汇总：按术语给总数与按物种计数，或按实体名检索，可加物种过滤。
  **注释关联不是表达量或表型测量值**；不提供 OBO/OWL 整文件下载或子树裁剪。
- 版本锚：Planteome release 6.0（2026-01；浏览器页脚“Last data loaded on 2026-01-26”）；许可 CC BY 4.0。
- 题池：`docs/retrieval-tuning-2026-11-22/pending-new-source-questions.tsv` 追加 PLT-Q01…Q05
  （3 可答 + 2 拒答），并更新 `pending-new-source-frozen-manifest.json`。

### 新增：第 20 源 OrthoDB + 3 个工具（78 → 81）

- 新增源 `orthodb`（T1，OrthoDB）：`https://data.orthodb.org` 的 URL/JSON 接口，
  用户指南见 `https://www.ezlab.org/orthodb_v13_userguide.html#api`。源 19 → 20，工具 78 → 81
  （源工具 76 → 79 + 2 元工具）。
- `orthodb_search`：按关键词 / 基因 ID / 物种搜直系同源组（OG），返回 OG ID、层级、基因数、
  `present_in` 物种数与上游 `count`；Viridiplantae 用 `level=33090`。`skip` 越过末尾单独报，
  不冒充 0 条命中；`count=0 + data=null` 落 `NO_DATA_SENTINEL`。
- `orthodb_og`：取单个 OG 的 `/group` 注释与 `/tab` 成员表；完整 7 列 TSV 落本地缓存并写
  manifest（URL/状态/字节/sha256/取数时刻/许可），正文只给物种分布与少量样例。
  `present_in`（组内物种数）与 `species_count`（层级总物种数，33090 = 413）分开报。
- `orthodb_species`：列 clade（默认 33090 Viridiplantae）的物种目录，给出学名、`taxon_id`
  （`taxid_version`，如 `3702_0`）与组装；同时报 `/current`、v13、v12 的 release_id
  （实测 v13.0 / v12.2）。上游没有发布日期，不推断。
- 实测要点：旧 `ODB2-01`（v12 `search?query=Arabidopsis%20thaliana`）复现 200 / 21,083 B，
  v13 同查询 200 / 21,210 B；`ODB2-02`（`/v12/download/` 与 `/v13/download/`）复现 403 / 153 B；
  首页 200 / 12,807 B，JSON-LD 许可为 CC BY 4.0。v13 `species?clade=33090` 200 / 61,686 B / 413 物种。
  `/group?id=<不存在>` 是 200 + `null`；`/og?id=` 的 404 是端点不存在——两者都不判成
  `NO_DATA_CONFIRMED`。
- 口径：**OG ≠ 基因家族/结构域家族**；OG ID 是 v10+ `<cluster>at<taxid>`，v12/v13 不保证继承，
  EOG 旧编号不做映射；成员 `pub_gene_id` 是物种内公共编号/符号（不保证唯一），不能跨物种当模型 ID；
  **只做查询级**，不提供整包下载或全库镜像。
- `/catalog` 源语义登记 `orthodb`；`SERVICE_REVISION` 19 → 20。未改 `docs/paper/`、`market/`、
  `SOC-GWAS/`、冻结题集与检索层匹配规则；新源 5 题只进 pending 池。

### 新增：第 19 源 BAR + 5 个工具（73 → 78）

- 新增源 `bar`（T1，Bio-Analytic Resource for Plant Biology，多伦多大学）：
  `https://bar.utoronto.ca/api`，官方 Swagger 2.0（`/api/swagger.json` 实测 200 / 32,027 B / 58 path）
  + `/api/` Swagger UI。源 18 → 19，工具 73 → 78（源工具 71 → 76 + 2 元工具）；`SERVICE_REVISION` 18 → 19。
- `bar_search`：Gaia 别名检索（名称/别名/ID → 跨物种 locus/geneid/别名）；404 `Nothing found`
  是 not-found 哨兵，只表示本次无别名匹配。
- `bar_expression_datasets`：列 14 个实测物种的 eFP/微阵列 view→database 目录；
  非拟南芥微阵列数据集多要求 Affymetrix 探针号，BAR 没有公开的 gene→probe API。
- `bar_expression`：取单基因在某 dataset 的样本级值（record_count、范围、中位数、最高/最低样本）；
  **值是数据集内处理后信号，不是 raw counts**（eFP 帮助页：Absolute 模式按阈值缩放；API 不暴露
  mode/归一化），跨数据集/物种不可直接比较；空记录标 AMBIGUOUS，不写“不表达”。
- `bar_interactions`：拟南芥走 AIV 2.0 文献互作（POST `/interactions2/cgi-bin/get_interactions_dapseq.php`，
  reference + MI + pcc，legacy CGI 不在 OpenAPI）；水稻走 `/api/interactions`（只有
  total_hits/Num_species/Quality/pcc，**没有证据类型/实验方法/文献字段，不称实验验证、也不称预测**）；
  不返回 PDI；0 条不等于无互作。
- `bar_localization`：拟南芥走 SUBA4（POST `/interactions2/cgi-bin/suba4.php`，
  `includes_experimental` / `includes_predicted` flags + 位置分数；无 homolog 分类，`include_homologs`
  实测被忽略）；水稻走 `/api/loc`（只有 `predicted_location`，无证据分类，**不是 SUBA**——SUBA 是拟南芥库）。
- 可达性 / CAPTCHA：网页 eFP CGI `POST /efp_arabidopsis/cgi-bin/efpWeb.cgi` 实测返回
  `An error has occurred: Captcha failed`；本仓**不使用、不绕过**该表单，只用实测无 CAPTCHA 的
  `/api/` 与 AIV legacy CGI。2026-11-23 实测 `/api/efp_image/` 200 / 8 物种、
  `/api/gene_expression/expression/embryo/AT3G24650` 200 / 25 条值、`/api/gaia/aliases/ABI3` 200、
  `/api/interactions/rice/LOC_Os03g19590` 200 / 12 条、`/api/loc/rice/LOC_Os03g19590.1` 200。
- 许可 / 版本：BAR Open Data Policy 明确数据（含 eFP/ePlant 输出）**CC BY 4.0**，按数据集/工具引用；
  SUBA 数据 CC BY 4.0（引用 Hooper et al. 2017）。版本锚：about 页「BAR Version 23-09」；
  API `info.version=0.0.1`；eFP 数据集未声明版本，不猜。
- 边界：物种覆盖不均（eFP 图像 API 8 物种 / 表达数据集目录 14 物种 / 互作+定位 JSON 只有水稻）；
  BAR 论文写 29–33 物种，「32 物种」未在官方页面找到；不按论文规模声称覆盖，也不输出跨物种标准化矩阵。
- `/catalog` 源语义登记 `bar`；新源 5 题只进 pending 池（sha256 `6e116eb2…`，冻结 commit `2b8f5f1e`（rebase 后 hash 会变，见 PR 最终 head 的 frozen manifest））；
  未改 `docs/paper/`、`market/`、`SOC-GWAS/`、冻结题集与检索层匹配规则。
### 新增：第 18 源 QuickGO + 3 个工具（70 → 73）

- 新增源 `quickgo`（T1，EMBL-EBI QuickGO）：`https://www.ebi.ac.uk/QuickGO/services`，
  官方 REST 文档 `https://www.ebi.ac.uk/QuickGO/api/index.html`（200 / 15,610 B）；OpenAPI 2.0 的
  `/ontology/api.json` 200 / 42,525 B、`/geneproduct/api.json` 200 / 5,861 B（`/annotation/api.json` 先两次 200 / 0 字节、
  随后一次 200 / 48,118 字节，上游偶发空响应）。源 17 → 18，工具 70 → 73（源工具 68 → 71 + 2 元工具）。`SERVICE_REVISION` 17 → 18。
- `quickgo_annotations`：按 UniProt `geneProductId` 和/或 NCBI `taxonId`（可再按 `goId`、`qualifier`）
  查注释；逐条返回 GO term、aspect、evidence code（含 ECO）、qualifier、reference、taxon、assignedBy；
  证据码按实验 / IEA / 其它计算 / 作者声明分列，完整一页响应落盘 + manifest。
- `quickgo_term`：单 GO term 的定义、aspect、直接父级（`terms/graph` 的直接边）、直接子级、
  同义词、secondaryIds 与 obsolete/替代状态（obsolete 给 `replacements` 与废弃说明）。
- `quickgo_term_genes`：GO term + taxon → 被注释的 UniProt 基因产物（symbol / qualifier / assignedBy），
  并按 evidence code 汇总本页计数。
- 口径：**GO 注释 ≠ 富集**（不做背景集/超几何/BH/p 值）；**IEA 是电子推断，不是实验证据**；
  qualifier（含 `NOT` / `contributes_to`）原样保留；geneProductId 只认 UniProt accession，
  不做隐式跨库映射；`pageInfo.total` 是总页数、`numberOfHits` 是总注释条数，两者不混。
- 错误形态：无效 GO id 实测 **200 + 空 results**（不是 404）；非法 taxonId 400 / 146 B（`{"url","messages"}`）；
  未登记路由 404 HTML `Whitelabel Error Page`。本源**没有 not-found 哨兵**，200 空 / 400 / 404
  一律 `AMBIGUOUS_NO_DATA`，不写成“没有注释 / term 不存在”。
- 实测：3702 注释 `limit=2` 200 / 1,037 B（QGO3-01）、`limit=1` 200 / 560 B（QGO2-01）；
  小麦 4565 200 / 1,095 B；玉米 4577 200 / 1,416 B；Q10MG9 200 / 3,066 B（taxon 39947）；
  `GO:0003677 + 3702` 一页 100 条 200 / 51,952 B（7,897 条 / 79 页）；term 200 / 1,407 B（complete 20,180 B）；
  `/ontology/go/about` 200 / 122 B（GO release 2026-11-21）。
- 许可：**A 档，CC BY 4.0**。GO Consortium《Citation Policy & Terms》
  （`https://geneontology.org/docs/go-citation-policy/` 200 / 24,216 B）原文「Gene Ontology Consortium
  data and data products are licensed under the Creative Commons Attribution 4.0 Unported License.」；
  EMBL-EBI Terms of Use（200 / 30,260 B）要求按良好科学实践署名、资源级附加条款优先。
  工具尾注与落盘 manifest 都写 CC BY 4.0 + GO release + 访问日期。
- `/catalog` 源语义登记 `quickgo`；新源 5 题只进 pending 池；未改 `docs/paper/`、`market/`、
  `SOC-GWAS/`、冻结题集与检索层匹配规则。

### 分析插件 M5：执行器 + 出版级图件 QC + 并发隔离（新增，不改五工具入参）

- 新增 `analysis/executor/`：`prepare/submit/poll/collect/cancel` 五方法接口；本地子进程执行器
  在 M3 SIF 里真跑 `wheat-mads` 第 06 步（rc=0，5 个产物 md5 与基线 5/5 一致）；
  SSH 适配器只交契约 + 四类失败分类（`EXECUTOR_UNREACHABLE` / `EXECUTOR_AUTH_FAILED` /
  `ENV_MISSING` / 超时）；`run.json` 记 argv/exit/started/ended/seconds/outputs[{path,md5}]/executor/环境快照。
  同一 run 断点续跑：从第一个非 0 / 产物 md5 不符的步继续，已完成步 md5 命中即跳过。
- 新增 `analysis/figure_qc/`：PyMuPDF 读 PDF 矢量几何的出版级 gate（文字-文字、文字-图元重叠
  默认 0.15、出画布、实测字号 < 7 pt），阈值进 `thresholds.tsv`；合成负例 4/4 被抓住、
  正例 PASS；现有 wheat 5 图 5/5 FAIL（真实结论，未放宽阈值）。
- `analysis_verify` 增加出版级图件 QC 阶段：只对 run.json 登记的 PDF 图件生效，
  FAIL 不返回 ready；无 PDF 的 run 标 `applicable=false`，五工具入参与其余行为不变。
- 并发隔离：run 目录 `<data_dir>/runs/run-<user>-<时间>-<nonce>/`，`flock` 按 data_dir + 步骤
  加锁（冲突 `RUN_LOCKED`），并发 run 配额默认 2（超限 `QUOTA_EXCEEDED`）、单 run 磁盘上限、
  失败 run 的手动 `reap` 清理；不同调用方 run 目录互不覆盖。
- 未跑完整 11 步、未真跑远端、未改算法/参数默认值、未加 cron/systemd。

### 新增：第 16 源 JASPAR（TF 结合矩阵）+ 3 个工具（64 → 67）

- 新增源 `jaspar`（T1，JASPAR / https://jaspar.elixir.no/）：有文档化 JSON API
  （`/api/v1/docs/`）。源 15 → 16，工具 64 → 67（源工具 62 → 65 + 2 元工具）。
  JASPAR 2026（release 11，release_date 2025-12-31，PubMed 41325984，doi 10.1093/nar/gkaf1209）。
- `jaspar_motifs`：植物组矩阵检索（物种/tax_id、TF 名、class、family、collection；分页 + 总数）；
  `version=latest` 时每个 base_id 只留最新版（1,100），默认含历史版本（1,745）；
  `include_details=true` 对当页最多 10 条再取详情补 class/family/物种/长度/共识。
- `jaspar_motif`：单矩阵详情（PFM 十进计数、由 PFM 本地计算的 IUPAC 共识、长度、class/family、
  物种、PubMed/UniProt、矩阵版本、release 锚）；完整响应内容（解析后的 JSON，PFM 计数归一）与
  请求/上游 body sha256 落成溯源信封到 `~/.cache/plantomics/jaspar/matrix/<matrix_id>.json`，正文只给摘要。
- `jaspar_tf_family`：按 TF class/family（上游子串匹配）列植物组里有矩阵的 TF 成员与 matrix_id，
  分别报命中矩阵数与不同 TF 名数；宽家族按 `max_matrices`（默认 300，上限 500）截断聚合并明说。
- 实测要点：`tax_group=plants` 列表 200 / 2,335 B（count 1,745，含历史版本）；`version=latest`
  200 / 2,349 B（count 1,100）；矩阵详情 MA0570.3 200 / 849 B（PFM 10 列，class=bZIP，拟南芥 3702）；
  不存在的编号 404 / 23 B `{"detail":"Not found."}`（DRF 通用 404，**不注册 not-found 哨兵**，
  六态按 `AMBIGUOUS_NO_DATA`）；release 11 / 2026；about 页原文 CC BY 4.0。
  26 个植物物种逐个 `tax_id` 实测有矩阵（合计 1,745，与总数一致）；小麦 58 / 拟南芥 1,236 /
  玉米 131 / 水稻（Oryza sativa）30（均含历史版本）。
- 口径：**motif ≠ 调控关系**；JASPAR 是 TF 结合矩阵，不是「某 TF 调控某基因」的实测关系，
  不提供靶基因预测/调控网络/序列扫描；矩阵按 TF 名组织、**不带物种基因模型 ID**，
  本仓不做隐式映射；1,745 不代表覆盖全部植物。
- `/catalog` 服务字典新增 `motif`（TF 结合 motif，第 16 源归属）；源语义登记 `jaspar`；
  `SERVICE_REVISION` 15 → 16。未改 `docs/paper/`、`market/`、`SOC-GWAS/`、冻结题集与检索层匹配规则；
  新源 5 题只进 pending 池。

### 新增：第 17 源 AlphaFold DB + 3 个工具（67 → 70）

- 新增源 `alphafold`（T1，Google DeepMind + EMBL-EBI）：
  `https://alphafold.ebi.ac.uk/api`，官方 OpenAPI 3.0（`/api/openapi.json`，2026-11-23 实测
  200 / 39,586 B / 5 条 path）。源 16 → 17，工具 67 → 70（源工具 65 → 68 + 2 元工具），
  `SERVICE_REVISION` 16 → 17。
- **许可门槛先过**：`GET /about` 200 / 97,478 B，原文「Data is available for academic and
  commercial use, under a CC-BY-4.0 licence.」；同页要求署名 EMBL-EBI 并引用论文，
  另受 [EMBL-EBI Terms of Use](https://www.ebi.ac.uk/about/terms-of-use/) 约束。⇒ 可再分发 +
  必须署名，按 A 档接入；尾注/落盘 manifest 都带许可与模型版本。
- `alphafold_model`：按 UniProt accession 或模型 ID（`AF-<accession>-F<n>`）取**预测**模型元数据
  （`latestVersion`、覆盖区间、平均 pLDDT、四档占比、PDB/mmCIF/逐残基 pLDDT URL）；
  多 fragment 时逐条列出，不把单条当全长。
- `alphafold_confidence`：逐残基 pLDDT 的分段统计（整体均值/极值、四档占比、
  按 50 残基窗口的最低窗口、连续 `<70`/`<50` 区段）；可选残基区间与 fragment。
- `alphafold_file`：PDB/mmCIF 落盘（路径 + 字节 + sha256 + manifest，缓存命中复核 sha256，
  单文件默认/最大 100 MB），结构正文不进模型上下文；不接 bcif。
- 口径：**预测结构 ≠ 实验结构**（没有 PDB ID/分辨率）；**pLDDT 是置信度，不是结构正确性**
  （分层用 Jumper et al. 2021 的常用口径，半开区间让 90/70/50 边界确定）；**fragment ≠ 全长**
  （上游 download 页说明 >2,700 aa 拆 1,400 aa 重叠片段，且只在人类参考蛋白质组归档文件里）；
  **只有 UniProt 条目**（合法格式但未收录实测 `404 + {}`，不是「无结构」；基因名/isoform 不接受）。
- 实测：`/api/prediction/P17839` 200 / 1,972 B（拟南芥 AGAMOUS，252 aa，v6，mean pLDDT 79.06）；
  P46290 200 / 1,717 B；P0ZZZ9 404 / 2 B（`{}`）；NOTANACC 400 / 101 B；逐残基 pLDDT 200 / 3,452 B；
  PDB 200 / 168,884 B、mmCIF 200 / 242,645 B（文件主机不带 UA 会 403；HEAD 的大小头是
  `x-goog-stored-content-length`，与 GET 落盘字节不一致，以 GET 为准）。
- `/catalog` 的封闭服务词表没有「蛋白结构」key，按 Plant Reactome 先例**不新增 key**，
  本源归入 `sequence` 并在 manifest/工具描述写明工具本身不返回序列；能力目录登记 3 个工具
  （`annotation` × 2、`download` × 1）与步骤契约（均 `fetch`，消费 `protein-id`）。
- 新源 5 题（3 可答 + 2 拒答）只进 pending 池（冻结 commit `2be5a614`）；未改
  `docs/paper/`、`market/`、`SOC-GWAS/`、冻结题集与检索层匹配/排序/阈值。
  附带修一处显示缺陷：`hub_find_sources` 的「另有 N 个命中源未展示」原先排在候选明细之后，
  逐物种行变长后会被尾部截断吞掉；现移到明细之前，保证截断时仍如实交代少列了几个源。

### 新增：第 15 源 Plant Reactome + 4 个工具（60 → 64）

- 新增源 `plantreactome`（T1，Gramene/Plant Reactome）：`https://plantreactome.gramene.org/ContentService`，
  Swagger 2.0（`/v2/api-docs`，实测 200 / 73,534 B / 62 条 path（GET 50 + POST 12））。源 14 → 15，工具 60 → 64
  （源工具 58 → 62 + 2 元工具）。`SERVICE_REVISION` 14 → 15。
- `plantreactome_species`：145 物种目录（taxId / 学名 / 缩写），本地过滤 + 分页；
  `include_pathway_counts=true` 时为 ≤5 个物种取 `/data/schema/Pathway/count`，不默认扇出 145 次。
- `plantreactome_pathways`：top-level 或关键词通路检索（`types=Pathway`，服务端分页）；
  每行标 curated / projected，并给物种通路总数（水稻 351 / 全库 38,680）。
- `plantreactome_pathway`：单通路层级/直接子事件/参与者基因，query+hierarchy+participants 落盘并写
  manifest（URL/状态/字节/sha256/时刻/许可/Version 24）；直接子事件 >40 时不展开参与者
  （top-level participants 上游实测 >60 s）。
- `plantreactome_gene_pathways`：水稻基因 ID（UniProt / RAP-DB / MSU / 基因名）反查通路；
  检索命中后回读 `referenceEntities` 核实，不做隐式映射；其他物种用实体 stId（`entity_id`）。
- 口径：**只有水稻是人工 curated**；其余物种是 orthology 投影（`isInferred=true`、
  `evidenceType="inferred by electronic annotation"`），工具正文与 `/catalog` 盲区都标明“投影不是实验证据”。
  404 是**双层 JSON 信封**（外层 JSON 字符串）`code=404 reason=NOT_FOUND`，已登记 not-found 哨兵。
- 实测：`/data/species/all` 200 / 24,179 B / 145 物种；`eventsHierarchy(Oryza sativa)` 200 / 349,766 B /
  2,835 events；`pathways/top` 200 / 1,765 B / 6；`Pathway/count` 200 / 38,680；`database/version` = 24。
  release 页写 139 species，与 API 145 条两个口径都记录，不合并。
- 许可：数据 **CC BY 4.0**（License Agreement §1(c)），需署名 Plant Reactome + 版本 + 访问日期；
  改版不得使用 Plant Reactome 名称/标识符；引用 Gupta P. et al. (2024) Nucleic Acids Res 52(D1):D1538–D1547。
- `/catalog` 源语义登记 `plantreactome`；新源 5 题只进 pending 池；未改 `docs/paper/`、`market/`、
  `SOC-GWAS/`、冻结题集与检索层匹配规则。

### 新增：第 14 源 Kew Tree of Life（PAFTOL）+ 4 个工具（56 → 60）

- 新增源 `kewpaftol`（T2，Royal Botanic Gardens, Kew）：SFTP 站点的 HTTPS 镜像
  `https://sftp.kew.org/pub/treeoflife/`，Apache 目录索引 + 静态 Newick（无 JSON API，够不上 T1）。
  源 13 → 14，工具 56 → 60（源工具 54 → 58 + 2 元工具）。
- `kewpaftol_tree_list`：species / family / order 级树文件与 353 个基因树（Angiosperms353 gene ID +
  exemplar 基因/物种 + `In_tree`）；`keyword` 只做本地子串过滤。目录 Size 是列表的 1K 取整值，
  不是 `Content-Length`。
- `kewpaftol_tree_get`：整树落盘 + 摘要（tips/物种/order/family/支持值 + tip 样例），可选 `contains`
  在 tip 标签里定位物种；写 manifest（URL/状态/字节/sha256/取数时刻/许可/引用）。正文不含 Newick；
  超过 8 MB 拒收，不截断后当完整树；species 级只开 main / support_values / wastral。
- `kewpaftol_tree_annotate`：从 release notes 读 release 4.0、CC BY 4.0、署名
  Baker et al. 2022（Syst Biol 71: 301–319）与 tip/支持值口径；**发布日期上游未声明**，
  目录 Last modified 是文件时间，不冒充发布日期。
- `kewpaftol_tree_taxon_overlap`：基因树 ↔ 物种树按完整 tip 标签对齐（matched / gene_only /
  species_only + 指定物种两侧 tip 数）；这是标本/序列级对齐，不是基因模型级，也不做拓扑比较。
- 实测要点：物种树 200 / 1,206,500 B / 2.39 s（20,485 tips / 20,383 genus_species / 69 orders /
  424 families），基因树 4471 200 / 1,281,711 B（16,594 tips，全部 tip 能在物种树里按标签找到）；
  release notes 写 64 orders / 417 families / 20,375 species，与解析口径不同，不做换算。
  tip 是 `<Order>_<Family>_<Genus>_<Species>_<Sequence_ID>`，Sequence_ID 可能是 SRA run、
  基因组 accession 或多次 run 拼接，**不是 taxon ID**；基因 ID 是 Angiosperms353 泛物种概念，
  **不是物种基因模型 ID**。
- 许可：Kew Tree of Life data 为 **CC BY 4.0**（release notes `Licensing` 段原文），
  引用要求见 `Citing us` 段；Kew 主站 Terms 页 2026-11-22 两次 Cloudflare 403，数据集之外的条款未读到。
- `/catalog` 源语义登记 `kewpaftol`；`SERVICE_REVISION` 13 → 14。未改 `docs/paper/`、`market/`、
  `SOC-GWAS/`、冻结题集与检索层匹配规则；新源 5 题只进 pending 池。

### 新增：第 13 源 Expression Atlas（GXA）+ 3 个工具（53 → 56）

- 新增源 `gxa`（T1，EMBL-EBI Expression Atlas）：只实测小麦（18 个实验，2026-11-22）。
  源 12 → 13，工具 53 → 56（源工具 51 → 54 + 2 元工具）。
- `gxa_list_experiments`：按物种本地过滤实验目录（上游忽略 `species` 参数，一次返回 4,562 条 /
  2.6 MB，进程内缓存 10 分钟）；`include_groups=true` 时逐实验取详情算 assay group × 重复
  （最多 12 个），其余标“未查”。
- `gxa_expression_matrix`：按 accession + `raw_counts|tpm|fpkm` 下载矩阵到
  `~/.cache/plantomics/gxa/<accession>/`，写 manifest（URL/状态/时间/字节/sha256/行列/格式/ID 体系），
  `refresh=true` 强制重下。**raw_counts 是 sample-level；tpm/fpkm 是 assay-group 级（g1…g7），
  不是 per-sample**。
- `gxa_annotate_samples`：只采信 `configuration.xml` 的 assay_groups，输出 assay→group→生物学重复/
  技术重复；技术重复合并为同一生物学重复。
- 实测要点：E-MTAB-2137 = 30 assay / 7 assay group / 28 个生物学重复（g2 的 6 个 assay 含 t1、t2
  两对技术重复）；raw counts 首列是 `TRIAE_CS42_…`（TGACv1），而 heatmap/TPM 是 `TraesCS…02G…`
  （IWGSC 02G），**两套 ID 不能按行直接对齐**；GXA 未声明注释小版本，manifest 写 unknown/代次。
- 许可：copyrightable material 为 CC BY 4.0（再分发需署名并引用 Expression Atlas）；软件 Apache 2.0。
- `/catalog` 源语义登记 `gxa`；`SERVICE_REVISION` 12 → 13。未改 `docs/paper/`、`market/`、
  `SOC-GWAS/`、冻结题集与检索层规则。

### 新增：第 12 源 WheatPanRef + 3 个工具（50 → 53）

- 新增源 `wheatpanref`（T2，中国农业大学小麦泛参考基因组 v1.3）：39 个小麦基因组的基因 ID
  同行映射、41 个组装 ↔ WheatPanRef 单跳坐标转换、三个大文件的异步下载。源 11 → 12，
  工具 50 → 53（源工具 48 → 51 + 2 元工具）；WheatOmics 仍 16。
- `wheatpanref_gene_id_convert`：三态 `mapped/unmapped/not_found` 分开报，任何状态都不落
  `NO_DATA_CONFIRMED`；带 `built_at` / `source_sha256` 版本锚；422 按 allow-list 翻译；
  完整请求证据超 1536 B 时本地拒绝并给出本批最多几个（D2=A1-a）。
- `wheatpanref_liftover`：方向/染色体/坐标客户端校验（小写下划线命名、1-based closed、
  区间 ≤1 Mb、Mt/Pt 本地拒绝）；`status=unmapped` 是 200 正常结果；`mappings` 不含输入子区间，
  正文明确不声称覆盖率；meta 5 分钟 TTL 缓存 + `refresh=true`。
- `wheatpanref_bulk_download`：单工具 action 状态机（start/status/verify/cancel/cleanup），
  传输交给 `src/download/`（curl `-C -` 断点续传），detached worker + 状态文件 + MD5 校验；
  GFF3（38.6 MB）为默认，两个 FASTA（5.47/4.30 GB）需显式指定。站点未找到 licence/terms 声明。
- `/catalog` 服务字典新增 `liftover`（坐标转换）；`SERVICE_REVISION` 11 → 12。
- 未改 `docs/paper/`、`market/` 与公开仓；论文影响清单见 PR 描述。

### 变更

- 默认推荐集 `DEFAULT_SET_SOURCES` 加入 `wheatpanref`（静态回滚模式下默认下发 53 工具，
  仍只触发软建议警示；按需展开默认仍是 2 个元工具）。
- 默认推荐集加入 `gxa`：静态回滚模式下默认下发 56 工具（仍只触发软建议警示；按需展开默认仍是
  2 个元工具）。

## [plantomics-hub 0.2.2] — 2026-11-14 已发布

> **BREAKING**：默认会话 `tools/list` 从 41 个工具变为 **2 个元工具**，业务工具按 top-5 按需展开；回滚变量 `PLANTOMICS_ON_DEMAND=0` 可回到 49 工具静态全量。
>
> 2026-11-14 作者定：按需展开走 0.2.2 patch，不升 0.3.0；0.2.1 已发不回收。此前的变更。

### ⚠️ 破坏性变更：HTTP 默认会话从「全量 49 工具」变成「2 个元工具 + 按需展开」

- HTTP 出口引入 `Mcp-Session-Id` 会话态；默认会话 `tools/list` 只返回 `hub_find_sources` + `hub_status`。
  调 `hub_find_sources` 后，命中的业务工具按 top-N（每次 ≤5）展开进**本会话**，并发
  `notifications/tools/list_changed`；宿主重拉后模型当轮即可调用。
- `/catalog.budget.defaultSetTools` 语义改为「默认会话实际下发数」（默认 2）；新增
  `catalogTools`（49）/ `expandableTools`（47）/ `onDemand` / `expandPerCallMax` /
  `sessionExpandHardMax` / `sessionExpandSoftMax`。`defaultSources` 在按需展开模式下为空数组。
- `hub_status` 的读数拆成「目录 / 默认下发 / 已展开 / 上限」；正文标签由「默认推荐集」改为「默认下发」。
- 回滚：`PLANTOMICS_ON_DEMAND=0` 回到切换前的逐请求无状态 + 49 工具，读数与切换前一致；
  显式订阅（`x-plantomics-sources` / `PLANTOMICS_SOURCES`）仍是静态子集，不做展开。
- 真实验收：HTTP + DSH `0.2.1-rc.5` 会话里「默认 2 → find 展开 → 宿主重拉 → 当轮调通」；
  不发通知的对照组 0/5 调不动。设计、判据、逐轮记录与证据见
  `docs/architecture/按需展开-2026-11-13/`（私有仓记录，未公开）。
- 未改论文与图件；图 2 / 图 1 的过时项与建议值见该目录的 `影响面清单.md`。

## [plantomics-hub 0.2.0] — 2026-11-08 已发布（误升；此前的合并请求未合并）

> 本段是当前包线（`plantomics-hub`），与下方 `[0.2.0] — 2026-10-28`（旧包 `dsh-plugin-plant-omics` 时期）
> 不是同一条版本线。
>
> **2026-11-08 事实与方向纠正**：0.2.0 已经此前的变更分支打出 `v0.2.0`、发布到 npm 并部署到公网
> （npm `latest` / 市场 `versions[0]` / `/healthz` 均为 0.2.0），但此前的合并请求 **未合并进 main**。
> 作者在此前的变更中明确：41→35 只是收紧静态清单，**没有架构改变，不应升 minor**；默认集方向回到
> 「2 个元工具 + 意图按需展开」。因此本段保留为发布记录，**35 静态默认集口径作废**，不再作为目标。
> 版本路径：0.2.0 保留并标注误升（不删、不覆盖、不重发、不强推）；后续非架构修复走 0.2.1 补丁，
> 架构版本走 0.3.0。详见 [`docs/架构-按需展开-2026-11-08.md`](docs/架构-按需展开-2026-11-08.md)。

### ⚠️ 破坏性变更：默认会话的工具从「全库」变成 35 个

- **默认加载集不再等于全库**：默认会话只加载 `DEFAULT_SET_SOURCES` 清单里的 7 个源
  （`wheatomics` / `gramene` / `ensemblplants` / `ic4r` / `strawberry` / `gwh` / `icg`）+ 2 个元工具
  = **35 个工具**。此前是"全库默认全部加载"，接入 UniProt 后全库 41 个，越过软建议 40 且会继续涨。
- **受影响的老用户**：`scod`（甘蔗）、`string`（蛋白互作）、`uniprot`（蛋白条目）**不再默认出现**。
  取回方式：请求头 `x-plantomics-sources: scod,string,uniprot`，或服务端 `PLANTOMICS_SOURCES=scod,string,uniprot`。
  不传这两个东西时，模型看到的就是那 35 个工具。
- **为什么算破坏性**：对已安装用户，"某个工具突然不见了"与"工具改名"同级——模型会答"没有这个能力"。
  所以按破坏性处理，并在 README 的默认加载说明里写明清单与取回方式。
- **可检查性**：`npm run check:counts` 现在核的是 **README 里的清单与 `DEFAULT_SET_SOURCES` 逐项一致**，
  不是核一句固定措辞；清单变了而 README 没改会直接红。

## [plantomics-hub 0.1.2] — 2026-11-07

> P2 三通道装机闭环，2026-11-07 发布：`v0.1.2` tag 触发 `publish-npm.yml` 成功，
> npm `latest` = 0.1.2，DSH 市场 `versions` 第一条同步到 0.1.2。默认集保持 41
> （切 35 属于 0.2.0，见上）。公网 `datamcp.moilab.net` 仍为 0.1.1，部署待授权。

### 修复

- **`npm run doctor` 不再查旧包名**：按当前包名 `plantomics-hub` 查找，旧包名
  `dsh-plugin-plant-omics` 保留兼容；`--installed <dir>` 同时接受 profile 目录
  （含 `node_modules/plantomics-hub`）与插件目录，干净安装验收可直接指向临时 profile。
- **市场索引与 npm 对齐**：`versions` 依次为 `0.1.2` / `0.1.1` / `0.1.0`（第一条即安装目标，
  `publishTimestamp` 取自 registry `time`）；卡片描述由 `build-copy.mjs` 解包 npm tarball
  生成（0.1.2：10 源 / 41 工具），不再写「7 源 / 34 工具」。
- **发布闸可用**：`counts --published` 不再因「市场索引落后于 npm latest」而报成取数失败
  （那会让 `build-copy.mjs` 在索引落后时根本跑不起来）；版本一致性改为明确的 mismatch：
  市场第一条必须等于 npm `latest`，否则 exit 1。
- **`publish-npm.yml` provenance 核对修复**：0.1.1 那次 publish 已成功（PUT 202），
  但同一秒查 attestation 返回 404，几分钟后同一 URL 才 200 —— registry 是异步落库的。
  改为最多 60 × 10 s 的有界轮询，并加「registry 上已有该精确版本则跳过 publish」的重跑保护；
  检查力度不降（最终仍要求 HTTP 200 且条目非空）。
- 站点已发布口径数据随 `market/copy.json` 重新生成（0.1.2：10 源 / 41 工具）。
- `package-lock.json` 顶部的版本字段此前停在 `0.1.0`，已随 `package.json` 的 `0.1.2` 对齐
  （只动版本字段，未改依赖）。

### 注意

- **四通道读数**：npm / DSH 市场 / 源码 = 0.1.2；公网云服务 = 0.1.1（`/healthz`），
  其 0.1.2 部署需要服务器访问授权（见 PR 的「需要作者给命令 / 授权」一节）。
- 依赖与 `check:wording` 未改动；CI 只修了 `publish-npm.yml` 的 provenance 核对。

## [plantomics-hub 0.1.1] — 未发布

### ⚠️ 参数契约变更（新增可选参数，但改变了既有工具的行为描述）

- **`wheatomics_variant_query` 新增可选参数 `offset`**（integer，默认 0，范围 0–499900）。
  - **为什么加**：`has_more=true` 时原文只给"缩小 region 后重查"一条路；实测 `offset=1&limit=2`
    能正常返回（14,086 命中场景），而命中密集时**缩小区间也缩不下去**——这条路走不通。
  - **不是上游缺陷**：上游一直支持 `offset`（默认 0、`limit` 默认 200 上限 5000），
    是本仓此前按输出预算做的取舍。本次是**增强，不是修 bug**。
  - **上限 499900 是本仓策略**（配合 `limit` 上限 100 覆盖 5000×100 页），不是上游硬限制。
  - **既有参数不变**：`dataset` / `region` 仍必填，`limit` 仍为 1–100 默认 20。
  - **输出变化**：`raw` 新增 `limit` / `offset`，`has_more=true` 时新增 `next_offset`；
    正文 `has_more=true` 由"本仓未暴露 offset"改为"用 offset=N 翻到下一页"。
  - **描述措辞同步更新**：删去"本仓不提供 offset……不要指望翻页"，改为翻页指引
    （否则旧描述会成为过时指引，让模型继续只推"缩区间"）。

### 变更的测试

- `test/wheatomics.test.ts` 里原先钉住"本仓不暴露 offset"的断言**已作废并反转**为"offset 已暴露且给出翻页指引"。
  这类断言提醒：**钉住"本仓不做某事"的测试，会在做那件事时挡住变更**。

## [plantomics-hub 0.1.0] — 首发候选（未发布；与旧包 dsh-plugin-plant-omics 0.1.0 不是同一条版本线）

### 形态变更（破坏性）

- 包名 `dsh-plugin-plant-omics` → **`plantomics-hub`**；插件改为**薄壳**，自身不注册任何工具。
- 工具改由**远程 MCP 服务**（Streamable HTTP）提供，模型看到的名字带命名空间：`mcp__plantomics-hub__<tool>`。
- 新增服务入口：`npm run serve` / `npx plantomics-hub-mcp`；`/healthz` 提供免鉴权健康检查。
- 服务端版本独立于包版本，形如 `0.1.0+svc.N.g<sha>`；工具集或源集变化时 `svc.N` 递增。

### 新增工具（6 源 28 工具）

- WheatOmics 新增三项：`wheatomics_cross_species_homologs`（跨物种同源，不区分直系/旁系）、`wheatomics_variant_datasets`、`wheatomics_variant_query`（按区间查，`total=0` 不等于该区间无变异）。

### 证据等级

- 上述三工具的 5 个 fixture 为**结构回放件（`simulated: true`）**，上游采集期整体 503；能证明解析自洽，**不能证明上游契约已被真实快照钉住**，恢复后须替换。

## [0.7.0] — 源码集成候选（未构建/打包/发布）

### 新增

- 接入 **Gramene v69**（T1，https://data.gramene.org/v69）：4 个意图工具——`gramene_search`（自由文本 `q`）、`gramene_gene`、`gramene_expression`、`gramene_taxonomy`。默认源码注册表为 **6 源 25 工具**。
- 入口区分：`/search` 收 `q`；其余三个只收 `idList`，描述写明"按 ID、不按名称"。把 `q` 传给非 search 端点只会得到空数组。
- **`idList` 按数组语义发送**：上游对数值型单值（`idList=4530`）返回 400（Expected type array but found type integer），本仓对单值也重复发送一次，并按 `_id` 去重；输出中注明这是规避写法，不隐藏在实现里。
- **身份对账**：gene/expression/taxonomy 会比对"请求 ID 集合"与"返回 `_id` 集合"——返回集合外的 `_id` 直接抛"身份不符"，不把无关记录当结果；请求了未返回的 ID 逐个列在正文与 `raw.missingIds`。
- **`/search` 的 `text/plain`**：该端点 content-type 是 text/plain 而正文是 JSON；本仓按正文解析，不按 content-type 分流，正文非 JSON 时按结构漂移失败。
- 查无语义：Gramene 是 **HTTP 200 + 空数组**（`/search` 为 `numFound=0`），报"本次返回 0 条"；`numFound>0` 且 `start` 越过末页时单独报"已越过末页"，不混为无匹配。
- 裁剪：单基因原始 8.5 KB（含 `xrefs`）只输出关键字段；表达每实验最多 3 个、每实验 2 个比较；`facet_counts` 不读、`ancestors` 只给长度。正文预算仍 1280 B，出处由公共层尾注完整给出。

### 说明

- 覆盖只写实测物种：`Oryza sativa`（taxid 4530）与 `Oryza sativa Indica Group`（39946001），**不声称覆盖禾本科**。
- `taxonomy` 只接受数字 taxid，前导零按数值归一（`04530` 与 `4530` 视为同一 taxid）。
- 数据版本只能写 v69（Swagger basePath）；与 Ensembl 版本的对应关系未核验。
- 版本同步为 0.7.0（`package.json`、lock 根条目、`SERVER_INFO.version`）。**仅到适配器、fixture、离线测试与注册集成，尚未构建、打包、真实探活或宿主验收。**

## [0.6.0] — 源码集成候选（未构建/打包/发布）

### 新增

- 接入 **IC4R**（NGDC 水稻信息共享平台，T1）：6 个意图工具——`ic4r_gene`、`ic4r_annotation`、`ic4r_circrna`、`ic4r_lncrna`、`ic4r_id_convert`，以及按染色体分页发现 locus 的 `ic4r_gene_list`。默认源码注册表变为 **5 源 21 工具**。
- 参数按 ID 空间拆分：gene/annotation/idConversion 用 `locus`；circRNA/lncRNA 用各自 `accession`（`…Circ…`/`…Lnc…`），描述中写明不是同一 ID 空间。
- 查无语义：上游查无是 **HTTP 200 + 0 字节正文**（annotation 为 `[]`）。0 字节报“无法确认是否存在”，`[]` 只表示本次未返回注释，均不判“记录不存在”；`bodyKind` 缺失时报“响应类型未知”而不猜测。
- 预算：正文预算 1280 B（1408−128）。circRNA 实测 182 bp 完整展示；lncRNA 实测 1,639 bp 因预算整条省略并说明“不是上游没有序列，也未截断”；annotation 按类别整块放入，放不下整组省略并报“另有 N 个功能类别未展示”。
- 新增 `ic4r_gene_list`：`chromosome` 仅接受页面下拉给出的 1–12/`Sy`/`Un`（**本仓白名单，不是上游限制**；上游对枚举外取值返回 200 + 零记录），`start` ≥0，`length` 本仓上限 50（上游上限未测），`draw` 固定。区分“记录数为 0”“start 越过末页”“0 字节正文”三种空。

### 说明

- 仅覆盖粳稻（japonica）单物种；接口文档为 2018 版，引用时写“IC4R 2.0（文档声明，2018-05）”，不当作数据版本。
- ID 映射只承诺已测方向（IC4R `locus` → MSU/RAP-DB），反向未测。
- 工具 `name`/`parameters` 为新增，不改既有工具契约；不涉及依赖变更。
- 版本同步为 0.6.0（`package.json`、lock 根条目、`SERVER_INFO.version`）。**本候选仅到适配器、fixture、离线测试与注册集成，尚未构建、打包、真实探活或宿主验收。**

## [0.5.0] — GitHub源码交付候选（未发布Release/npm）

- 新增 GWH 两工具与 ICG 两工具，并注册源级 probe 断言；默认源码注册表为4源15工具，保留按源启用。
- 新增四工具各实体的 MCP/DSH 离线回放、查无与模拟结构漂移验证。两源 raw 使用隐私白名单投影，不是上游原体；隐私检查不覆盖无标签电话/微信/人名。
- HTTP 新增可选 bodyKind：零长度为 empty，合法 JSON 为 json，缺字段未知；旧 data 行为不变。
- 版本及 lock 根版本同步为0.5.0，不重解依赖；旧工具 name/parameters 不变。已完成候选包隔离安装、四源probe及MCP调用验证；本机用户报告已安装，真实DSH问答验收仍未完成。
- 补充源码安装、DSH本地tgz安装、前置环境及回滚说明；辅助安装脚本不替代桌面插件管理器。源码推送不代表已有公开tgz下载入口。

## [0.4.0] — 源码候选（未打包/发布）

### 新增

- Strawberry Data Hub五个GET工具：catalog、gene_lookup、expression、synteny、tf_members；源覆盖描述为草莓及相关病原，按模块限定。批量序列和POST暂缓。
- 真实裁剪fixture及五工具双出口离线回放。TF成员响应未给release时标未知，不能借目录版本；表达和共线HTML404不当生物学不存在。
- 源级probe验证器：genes/status须满足enabled/available为true和示例字段结构；模拟禁用、不可用、漂移、429及CLI非零退出测试。probe仅证明所列端点。

### ⚠️ 兼容性收紧

- 公共出处不再300字符省略。Strawberry及WheatOmics均在联网前检查完整编码URL及呈现选项：超过1536 UTF-8字节明确拒绝，请缩小批次。工具名/参数类型/required不改，但旧版能发出的长ID批次可能不再接受；迁移见README。
- 尾注预留2560B、正文最多1408B，整个工具文本仍不超过4096B；异常上游版本元数据超预算明确失败，不静默切断版本或关键请求。

版本字面量候选同步为0.4.0；未修改MCP/DSH调用协议或依赖，未修改侧边栏实现。离线检查、真实probe、实际包及宿主验收分别报告，不以本条目宣称发布。

## [0.3.0] — 2026-10-28

新增 DSH 的**浏览器半边**：侧边栏「组学」入口 + 一个独立面板。工具契约（`name` / `parameters`）未变，
MCP 出口未变，因此**无破坏性变更**；已装的 0.2.0 可以照常升级。

### 新增

- **侧边栏入口与面板**（`src/client/bundle.js`，手写 lazy-CJS bundle）：注册在 `sidebar.footer.action`，
  点开显示源、工具、覆盖盲区与 MCP 配置说明。不抢占 `sidebar.settings`（single slot，属于设置外壳）。
- **构建期静态清单**（`src/client/catalog.ts`）：从 `ToolRegistry` 生成，构建时注入 bundle。
  面板顶部固定声明「静态快照 · 构建于 … · 不表示上游当前可用」；`lastProbe` **刻意不进清单**，
  不把构建期快照显示成运行状态。
- **`scripts/build-client.mjs`**：构建期断言「模块 id == 包名」「`exports["./client"]` 与
  `dsh.client.platform = "web"` 已声明」「产物语法正确」。这三条错了在浏览器里的表现都是
  「装了但没入口」，所以放在构建期而不是文档里。
- **清单与注册表一致性测试**（`test/client.test.ts`，10 例）：源/工具/必填参数逐项对齐；
  预算常量与 `scripts/stats.mjs` 对齐（漂移即红）；bundle 注册契约、卸载清理、静态文案。

### 变更

- 版本 `0.2.0` → `0.3.0`；`SERVER_INFO.version` 同步（`test/core.test.ts` 的单一来源断言盯着）。
- `npm run build` 在 `tsc` 之后追加客户端构建；产物 `dist/client/panel.js` 随包分发（`files` 已含 `dist`）。
- README 补侧边栏入口说明与「静态快照」口径；`docs/架构.md` §9 记四个决定及其代价。

### 未验证

- **真实 DSH 里入口可见、页面可打开**：待装 0.3.0 后由人确认。离线测试只证明形状与文案，
  不构成宿主层验收（§十一「完成声明与证据层级一致」）。

## [0.2.0] — 2026-10-28

本版本修复输出完整性、结构校验、错误处理与双出口一致性问题。

### ⚠️ 破坏性变更

- **`wheatomics_search_papers` 的参数 `since_days` 改名为 `sinceDays`**（与其余参数统一驼峰）。
  旧名不再被静默忽略：`invokeTool` 现在会校验 `additionalProperties`，传旧名会得到
  「未知参数：since_days」的明确报错。上游查询串仍是 `since_days`，改的只是对外参数名。

### 修复

- **表达查询会把籽粒条件裁掉且不显示标准差**（R02）：条件 ≤20 个时全部展示；输出 `均值±标准差`；
  新增 `condition`（按条件名过滤）与 `top`（超量时取前 N，按表达量降序）两个参数。
- **上游改字段被当成「查无结果」**（R03）：新增 `src/core/shape.ts`；关键容器缺失/类型错抛
  `UpstreamShapeError`，只有真的 `[]` 才算 0 条。
- **DSH 出口把配置错误降成可选日志**（R04）：`apply()` 同步阶段抛配置错误；工具注册「部分失败告警、
  全部失败抛」；拿不到 `tools` 服务时优先用 logger，无 logger 才抛。
- **输出预算不是字节口径**（R05）：`result()` 统一按 UTF-8 字节截断，先扣出处预算；出处尾注永不被截断。
- **缺值被渲染成 0**（P1）：新增 `toNum()`，`null`/`undefined`/`''` 一律渲染为 `-`，不再编造 `0 ± 0`。
- **45 s 总时长上限没生效**：每次请求的超时按剩余预算取 `min(timeout, remaining)`。
- **退避档位错位**：`BACKOFF_MS` 改为 `[400, 1200]` 并按"第几次重试"索引；429/503 优先服从 `Retry-After`（上限 10 s）。
- **MCP 出口丢弃取消信号**（R08）：两出口统一走 `src/core/invoke.ts`，传 `extra.signal` / `exec.signal`。
- **两出口错误说法不一**：DSH 侧也走 `describeError`。
- 注册表**非原子**：先全量校验再落库，抛错后不留半个注册表。
- 出处尾注只有 pathname（R06）：改为 `完整请求（含参数）/ 时间 / 版本口径`；超长查询串截到 300 字符并标注总长。
- `Math.min(...arr)` 在大数组上可能 RangeError：改 `reduce`。

### 新增

- `src/core/shape.ts`（入参 + 上游结构校验）、`src/core/invoke.ts`（两出口共用调用入口）
- `npm run stats` 预算自检，打印**紧约束是源还是工具**；已并入 `npm run check`
- `scripts/probe.mjs` 增加**业务信封判定**（`success:false` / `code≠200` 也算失败）与 `expect:'json'|'any'`（为 T2 预留）
- 测试 34 → **70 例**：新增 `test/http.test.ts`（重试/超时/取消/Retry-After/总预算）、`test/core.test.ts`（字节截断/结构校验/入参校验/注册表原子性/版本一致性）
- MCP 工具声明 `annotations.readOnlyHint: true`

### 变更

- 工程约束：输出预算改字节口径；出处要求含完整请求与时刻；`check` 纳入 build+stats；
  §10.2 重写（**20 个源 ≠ 120 个常驻工具**）+ 检索层三条验收标准；删除规则里的现状段。
- `README`：安装自查删掉不可执行的 `--dump-config` 一项；补「未验收宿主闭环 / 渐进式发现未实现 / 上游限流 / 输出按数据处理」四条限制。
- `docs/源登记表.md`：版本口径改为「只转述上游、不判定」，并更正此前 IWGSC v1.1 / v2.1 的转述不一致。
- `docs/新增一个源.md`：明确**信封按源各自处理**，不许照抄 WheatOmics 的解包器；补 `stats` 验收步骤。

## [Unreleased]

### 隐私与公开发布

- 排除内部记录、工作区规划、本机配置与临时产物；以 GitHub 用户名署名。
- 修正公开文档中指向内部材料的引用，补充可折叠的使用说明。

### 新增

- **`npm run stats` 预算自检**：打印源数 / 工具数 / 剩余额度，源 > 20 或工具 > 40 时非零退出
- **按源启用子集**（对应「各团队独立入口、边做边积累」）：
  `createRegistry({ enabled })`、环境变量 `PLANTOMICS_SOURCES`、dsh 插件配置 `sources`。
  传未知 id 直接抛错并列出可用源——不让它静默变成「零工具」。
- `CITATION.cff` 可引用元数据
- README 新增「只启用部分源」「兼容性」「引用」三节

### 变更

- 工程预算明确为最多 20 个**库**；
  工具总数 > 40 时**必须先实现检索层**，否则不许继续加源

### 文档

- README 的 DSH 安装段重写：先完全退出 DSH → `npm pack` 到 `plugin-archives/` →
  **必须被选进 `dsh.profile.bundles` 才会加载**（原先没写，是个会卡半天的坑）
- 源登记表补充 Strawberry Data Hub 的 Data API 核查信息。

## [0.1.0] — 2026-10-27

### 新增

- 地基：`src/core`（契约 / HTTP / 注册表硬校验 / 输出排版）
- 两个出口：stdio MCP server（低层 `Server`，纯 JSON Schema）与 DSH 原生插件
- 样板源 **WheatOmics**（T1，山东农大）6 个工具：
  - `wheatomics_search_known_genes`
  - `wheatomics_gene_detail`
  - `wheatomics_expression_projects`
  - `wheatomics_expression_query`
  - `wheatomics_search_papers`
  - `wheatomics_convert_gene_ids`
- 可达性实测脚本 `scripts/probe.mjs`（任一源失败即非零退出）
- 离线测试 26 例（单元 18 + DSH 装配 5 + MCP 协议握手 3）

### 说明

- 首批只接一个源，目的是先证明"骨架 + 真实接口"能端到端跑通；加源照 `docs/新增一个源.md`。
- 2026-10-27 当天上游 `/api/*` 出现过 503（反代层返回），非本仓问题，详见 `docs/源登记表.md` §四。
