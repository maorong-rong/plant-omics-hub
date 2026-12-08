# Strawberry GET fixtures（真实裁剪快照）

采集日期：2026-10-28，UTC 07:35:56–07:36:14（北京时间15:35–15:36）。本机 Windows，Node.js 内置 fetch，顺序低频 GET，每次完成后间隔约1秒；无鉴权、无POST、无批量、无导出，未触发429。先读[官方OpenAPI](https://sci.hainanu.edu.cn/strawberry/api/v1/openapi.json)参数再请求。本轮完整请求与采集信息均记录在下表及各文件capture中，不依赖仓外或未公开的过程记录；旧记录不作为本轮新实测。

追加采集：2026-11-11，UTC 05:29:43–05:30:14（北京时间13:29–13:30），经本机代理顺序低频 GET 两次空共线块 + 一次混合 geneOntology 基因，均为 HTTP 200 JSON、无鉴权、无POST、无导出；这三份存了 `rawBody` + `sourceSha256` + `rawBodySource: re-collected`，可由库内原体复算。

新契约追加采集：2026-12-08，UTC 12:31（北京时间20:31），直连 `curl --noproxy '*'` 顺序低频 GET：`/tf/status` 与八倍体 `FxaC_13g22210` 表达响应。两份均为 HTTP 200 JSON、无鉴权、无POST；`tf/status` 只保留 `catalogue.release`/`totalTfGenes`/`families`（58 个 family 完整），不打 species/assemblies；表达响应为完整小响应（5 组织、max=320.233、topTissue=Root），响应本身不含 `generatedAt`，因此工具正文只能写未知。

所有JSON文件使用 `{capture,payload}` 包装。`capture`包含完整实际URL、UTC时刻、HTTP状态、content-type、原始字节数和裁剪说明；适配器回放的是`payload`，而非包装对象。原始大响应不落地、不放模型上下文；实际数字不因裁剪重写。没有裁剪标记的payload为完整小响应。

API base：`https://sci.hainanu.edu.cn/strawberry/api/v1`。完整绝对请求见各capture.url。

| 文件 | GET路径和参数 | 观测与裁剪 |
|---|---|---|
| [catalog.json](catalog.json) | `/catalog` | 200 JSON，98703 B；保留全部15模块、limits、目录时间；assemblies.items只保留前3项（原60），删studyResources及genomeDownloads。测试不得把3当真实上游总量。 |
| [genes-status.json](genes-status.json) | `/genes/status` | 200 JSON，12374 B；enabled/available均布尔true，examples数组60项，每项species/version/geneId；保留完整正常小响应供probe回归。examples不是穷尽覆盖。 |
| [gene-lookup.json](gene-lookup.json) | `/genes/search?geneId=BCIN_01g00010` | 200 JSON，1837 B；Botrytis cinerea，响应版本原字符串，蛋白310 aa，无裁剪；CDS/蛋白不会默认进入工具文本。 |
| [gene-lookup-404.json](gene-lookup-404.json)、[HTML摘录](gene-lookup-404.html) | `/genes/search?geneId=NOT_A_REAL_GENE_999` | 404 text/html，4689 B；保留前600字符，不转成成功JSON或生物学不存在。JSON为采集包装，其payload是HTML字符串。 |
| [expression.json](expression.json) | `/transcriptome/search?geneId=FvesChr1G00279070.1` | 200 JSON，31260 B；保留全部9个组织聚合，samples仅前2项（原233）；detectedSamples=233不是自行推定的总样本数。单位原文batch-corrected TPM。2026-12-08 起适配器会显式补 `dataset=fragaria-vesca-strawberry-atlas-2026`（不再依赖服务端默认值）。 |
| [expression-ananassa.json](expression-ananassa.json) | `/transcriptome/search?geneId=FxaC_13g22210&dataset=fragaria-ananassa-prjna508389-organ-atlas` | 2026-12-08 采集：200 JSON，1599 B，完整小响应；5 组织、max=320.233、topTissue=Root、dataset 原字符串；无 `generatedAt` 字段。用于 C2 前缀路由与八倍体冒烟基线。 |
| [expression-empty.json](expression-empty.json)、[HTML摘录](expression-empty.html) | `/transcriptome/search?geneId=NOT_A_REAL_GENE_999` | 404 text/html，4689 B；不是成功的空组织/零表达，保留HTML前600字符。2026-12-08 新契约下，带 dataset 的同类 404 在适配层标 `INVALID_DATASET_GENE_PAIR`，不带 dataset 的未知前缀在联网前报 `DATASET_REQUIRED`。 |
| [synteny.json](synteny.json) | `/synteny/search?sourceAssembly=fxa_benihoppe&geneId=Fxa1Ag00001&targetAssembly=fxa_camarosa` | 200 JSON，7561 B；保留全部3块及总数、truncated=false、两个装配和analysisId；各context仅前1项。 |
| [synteny-empty.json](synteny-empty.json)、[HTML摘录](synteny-empty.html) | `/synteny/search?sourceAssembly=fxa_benihoppe&geneId=NOT_A_REAL_GENE_999&targetAssembly=fxa_camarosa` | 404 text/html，4689 B；不是成功的空共线块，保留HTML前600字符。 |
| [synteny-status.json](synteny-status.json) | `/synteny/status` | 200 JSON，5,707 B；24 个装配（id/species/version/ploidy/geneCount）与 pairCount/blockCount；完整原体入库，无裁剪。`strawberry_synteny` 用它校验装配 ID。 |
| [synteny-empty-blocks-2x.json](synteny-empty-blocks-2x.json) | `/synteny/search?geneId=FvesChr2G00180880&sourceAssembly=fves_v6&targetAssembly=fves_ruegen` | 200 JSON，691 B；真实空共线块（`totalBlockCount=0`、`blocks=[]`、`truncated=false`、`anchored=false`），2x 12/86 未取到样本之一；完整原体入库，无裁剪。 |
| [synteny-empty-blocks-8x.json](synteny-empty-blocks-8x.json) | `/synteny/search?geneId=FxaC_11g18370&sourceAssembly=fxa_camarosa&targetAssembly=fxa_benihoppe` | 200 JSON，726 B；真实空共线块（`totalBlockCount=0`、`blocks=[]`、`truncated=false`、`anchored=false`），8x 28/241 未取到样本之一；完整原体入库，无裁剪。 |
| [gene-mixed-2x.json](gene-mixed-2x.json) | `/genes/search?geneId=FvesChr1G00279070.1` | 200 JSON，10265 B；真实混合 `geneOntology` 50 项（IPR 5 / GO 42 / 无 IPR/GO 编号的结构域命中 3），完整原体入库，无裁剪；用于 IPR/GO 拆分与背景表、namespace 声明回归。 |
| [tf-status.json](tf-status.json) | `/tf/status` | 2026-12-08 采集：200 JSON，22535 B；保留 available、catalogue.release、totalTfGenes 与 **58 个 family**（name/tfCount/assemblyCount），未保留 species/assemblies。`strawberry_tf_members` 用它动态校验 family 并识别 MADS-box 拆分。 |
| [tf-summary.json](tf-summary.json) | `/tf/search` | 200 JSON，22576 B；mode=summary，total=166947，matches=[]，pageSize=0；保留release，各summary集合仅前2项；本工具禁止无筛选请求及意外summary。 |
| [tf-matches.json](tf-matches.json) | `/tf/search?family=ERF&page=1&pageSize=2` | 200 JSON，1007 B，total=10677、返回2条。summary=null，因此这次release未知，不能拿另次summary请求的release冒充。 |
| [tf-empty.json](tf-empty.json) | `/tf/search?family=NOT_A_FAMILY&page=1&pageSize=20` | 200 JSON，94 B；mode=matches、total=0、matches=[]。这是旧契约下**非法 family 的静默零值形态**，不是合法空结果；新适配层先用 `/tf/status` 拒绝非法 family，测试里换成合法 family 才允许解释为零。 |

参数核查：本轮先取`/openapi.json`（200 JSON），只打印GET参数摘要，不持久保存229 KB文档。geneId/species/version、dataset、sourceAssembly/targetAssembly名称与证据一致；TF family/species/assembly在OpenAPI为可重复form数组，本工具只传单值；type为字符串；page/pageSize为整数。仅family+page+pageSize组合实际请求过，其他组合有文档声明但不冒称已实测。本地module/top/maxBlocks/includeSequence不发往上游，进入完整出处呈现参数；maxShown=20亦记录。

测试内对正常payload的删字段、错类型、超长metadata、伪summary、空数组、超范围/多字节输入及429等均为**模拟反例**，不伪装为真实fixture。表达的成功空组织形态仍未确认；共线空块已由2026-11-11两份真采集件确认合法形态（`totalBlockCount=0`/`blocks=[]`/`truncated=false`），但只记「本次未取到」，不推断该基因与目标装配之间是否真有共线关系。404只能证明请求未获业务JSON，不能证明基因生物学不存在。
