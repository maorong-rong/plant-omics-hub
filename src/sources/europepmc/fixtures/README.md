# Europe PMC fixtures

采集日期：**2026-11-23**（Asia/Shanghai 22:43–22:55；UTC 14:43–14:55）。
采集方式：本机 `curl` 匿名直连 `https://www.ebi.ac.uk/europepmc/webservices/rest`，无 token / cookie / 个人信息。
上游版本：响应 `version` = **6.9**（Web 服务版本，不是数据快照号）。

共 **10 份**，全部带 `rawBody` + `sourceSha256`（`rawBodySource: re-collected`），
`payload = JSON.parse(rawBody)`；`sourceSha256` 对 `rawBody` 的 UTF-8 字节计算。

| 文件 | 真实 URL（相对 `https://www.ebi.ac.uk/europepmc/webservices/rest`） | HTTP | 字节 | content-type |
|---|---|---|---:|---|
| `search-core-arabidopsis-drought.json` | `/search?query=Arabidopsis%20thaliana%20drought&resultType=core&format=json&pageSize=2` | 200 | 11,562 | application/json;charset=UTF-8 |
| `search-empty.json` | `/search?query=zzzznotarealtermqqq&resultType=core&format=json&pageSize=10` | 200 | 182 | application/json;charset=UTF-8 |
| `record-pmid-21186353.json` | `/search?query=EXT_ID:21186353%20AND%20SRC:MED&resultType=core&format=json` | 200 | 14,865 | application/json;charset=UTF-8 |
| `record-pmid-41980393.json` | `/search?query=EXT_ID:41980393%20AND%20SRC:MED&resultType=core&format=json` | 200 | 9,089 | application/json;charset=UTF-8 |
| `record-doi-ng740.json` | `/search?query=DOI:%2210.1038/ng.740%22&resultType=core&format=json` | 200 | 14,814 | application/json;charset=UTF-8 |
| `record-pmcid-pmc3326587.json` | `/search?query=PMCID:PMC3326587&resultType=core&format=json` | 200 | 14,843 | application/json;charset=UTF-8 |
| `record-missing.json` | `/search?query=EXT_ID:999999999%20AND%20SRC:MED&resultType=core&format=json` | 200 | 238 | application/json;charset=UTF-8 |
| `citations-med-21186353.json` | `/MED/21186353/citations?format=json&pageSize=3` | 200 | 1,279 | application/json;charset=UTF-8 |
| `references-med-21186353.json` | `/MED/21186353/references?format=json&pageSize=3` | 200 | 2,932 | application/json;charset=UTF-8 |
| `citations-empty.json` | `/MED/99999999/citations?format=json&pageSize=2` | 200 | 128 | application/json;charset=UTF-8 |

## 每份的用途

- **检索正例**：`search-core-arabidopsis-drought`（`hitCount=32292`；两条记录里一条
  `isOpenAccess=N` 且**无 license 字段**，另一条 `isOpenAccess=Y` / `license=cc by-nc-nd`，
  用于验证逐条原样透传与「上游未给」分支）。
- **检索空**：`search-empty`（`hitCount=0`，`resultList.result=[]`；**HTTP 200 不是 404**）。
- **按 ID 取记录**：`record-pmid-21186353`（`license=cc by-nc-sa`、`isOpenAccess=N`，摘要为
  *Fragaria vesca* 基因组论文）、`record-doi-ng740` / `record-pmcid-pmc3326587`（同一记录，
  验证三种 ID 都路由到同一 core 查询结果）。
- **零被引记录**：`record-pmid-41980393`（`citedByCount=0`，用于验证 `europepmc_cite`
  在被引为 0 时不拉引用明细、并如实写 0 不等于从未被引用）。
- **查无**：`record-missing`（未知 PMID，`hitCount=0`；按 AMBIGUOUS_NO_DATA 呈现，
  不写「不存在」）。
- **被引**：`citations-med-21186353`（`hitCount=777`；`citationList.citation` 三条）。
- **参考文献**：`references-med-21186353`（`hitCount=35`；`referenceList.reference` 三条，
  上游 `request.offSet` 拼写就是 `offSet`，原样保留）。
- **空被引**：`citations-empty`（未知 PMID 的 citations，`hitCount=0` + 空数组）。

## 许可说明（B 档定案）

- **逐条许可**：`license` / `isOpenAccess` 是上游逐条字段，REST 记录里有就给、没有就缺；
  实测 `cc by-nc-sa` / `cc by-nc-nd` 等非商用许可，**不得写成整库 CC BY**。
- 站点 `https://europepmc.org/terms` 在本机 403（Cloudflare challenge），未读到站点条款；
  EMBL-EBI Terms of Use（200）只承诺不额外加限制，许可落回逐条数据。
- 官方参考手册（`EBI_Europe_PMC_Web_Service_Reference.pdf`，200 / 874,938 B）原文：
  「only the metadata and abstract will be sent in the response for most content. This is because
  most full text articles are under copyright and licencing restrictions that do not permit us to
  distribute them.」；`license` 字段定义是「The Creative Commons license (where provided) that is
  assigned to the article.」。
- 本源工具只回元数据 + 摘要，不下载、不返回全文；是否可再分发由使用者按逐条许可判断。
