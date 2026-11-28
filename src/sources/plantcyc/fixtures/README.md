# PlantCyc / PMN fixtures

抓取日期：**2026-11-24**（Asia/Shanghai 01:4x = UTC 2026-11-23 17:4x）。全部为匿名只读 GET，不含 token / cookie / 个人信息。
上游数据本体是 GCS 桶列表 XML + tab 分隔 TSV；另存 1 份 **WP REST 页面 JSON** 作为注册/许可边界的
可复核证据（`data-downloads-page.json`，带 `rawBody` + `sourceSha256`，计入 captured）。

| 文件 | 真实 URL | 状态 / 字节 / 耗时 | 保留了什么 / 裁掉了什么 |
|---|---|---|---|
| `data-dumps-root.xml` | `https://plantcyc-ftp.storage.googleapis.com/?prefix=pmn/Pathways/Data_dumps/&delimiter=/` | 200 / 2,487 B / 1.07 s | 上游原体逐字；19 个 `CommonPrefixes`（PMN1–PMN17 + PMN12.5 / PMN15.5）；无裁剪。sha256 `f3a16aa1b6875183567b573230d4432c6524b5b1520d0176236bc5b93339315f` |
| `pathways-listing.xml` | `https://plantcyc-ftp.storage.googleapis.com/?prefix=pmn/Pathways/Data_dumps/PMN17_December2025/pathways/` | 200 / 184,171 B / 1.37 s | 上游原体逐字；582 个 `Contents` = 581 个 `*_pathways.20261021` + 1 个零字节目录占位；无裁剪。sha256 `b0a3c806614d49cefa1bd45e4213f4f3b7db1164ec17c0281886a11a4bf01ef1` |
| `pmn-files-page.html` | `https://ftp.plantcyc.org/pmn/Pathways/Data_dumps/` | 200 / 1,452 B / 0.76 s（`curl -k`） | PMN Files 页原体；内联脚本 `var BUCKET_URL = 'https://plantcyc-ftp.storage.googleapis.com'`；证书 2026-11-22 过期，只能用 `-k` 读这个常量；sha256 `5887c5ebbfc15c142578ed73e6f230c8bcdc03a3e2d433cf6d2ca371bf17b000` |
| `data-downloads-page.json` | `https://plantcyc.org/wp-json/wp/v2/pages/326?_fields=id,link,title,content,modified` | 200 / 4,116 B / 2.24 s | 上游 JSON 原体逐字（`rawBody`）+ 解析后的 `payload`；标题 Data Downloads，正文含「Complete Databases … license agreement form」与 `Pathways ("nnn"cyc_pathways.yyyy.mm.dd)`；sha256 `D8B4F917632992DD0782F45E18A8C7E41B572538C30CEBBA19B1236DAA475226` |
| `aracyc-pathways-head.tsv` | `https://plantcyc-ftp.storage.googleapis.com/pmn/Pathways/Data_dumps/PMN17_December2025/pathways/aracyc_pathways.20261021` | 200 / 1,285,793 B / 1.87 s | **只保留前 61 行**（表头 + 第 1–60 条数据行，按原字节顺序逐字截取；覆盖 PWYQT-1 / PWY-6554 / PWY-6773 / NONOXIPENT-PWY / PWY-5337 五条通路）。完整文件 sha256 `6ee52217918297b331991ce27274f3e46442d0991e05cd8570e4234925b0bae6`；本裁剪件 sha256 `e25c3fa11af860be00198bb7082912c93f7252622ca022ffb74e0ea322886cec` |

## 端点 → fixture 对照

| 端点 | fixture |
|---|---|
| 桶根列表（release 前缀） | `data-dumps-root.xml` |
| `PMN17_December2025/pathways/` 目录 | `pathways-listing.xml` |
| `aracyc_pathways.20261021` | `aracyc-pathways-head.tsv`（前 61 行） |
| PMN Files 页（`ftp.plantcyc.org`，`curl -k`） | `pmn-files-page.html` |

## 失败路径的口径

- **WAF/HTML 拦截页、`IsTruncated=true`、HTTP 5xx、Content-Length 不符、截断文件**：不能按需让上游稳定返回，
  仓库里**不伪造“已采集”的 fixture**；这些形态在 `test/plantcyc.test.ts` 里用 `http` 桩构造，
  断言 `UpstreamShapeError` / `UpstreamError` 与“不写缓存”。
- 工具流测试用的目录是**测试路由数据**（`smallListing()`）：把 aracyc 的 `Size` 改成裁剪 fixture 的
  真实字节数，否则「目录 Size == 下载字节」的完整性校验会正确地报错。

## 关键事实（写进 `manifest.caveats`）

1. **注册边界**：`https://plantcyc.org/downloads/` 200 / 200,136 B / 1.22 s；Complete Databases 要 submit
   license agreement form，但 `Tab-delimited text files` 的 `Pathways ("nnn"cyc_pathways.yyyy.mm.dd)` 单列，
   匿名 GET 实测 200（见上表）。本仓只做查询级，不碰整库包。
2. **前端不可用、后端可用**：`https://ftp.plantcyc.org/...` 证书 2026-11-22 03:11:19 GMT 已过期
   （CN=ftp.plantcyc.org，Let's Encrypt YR2），TLS 校验失败；`http://` 301 到同一 https 前端。
   `https://pmn.plantcyc.org/` 200 / 212 B 是 Incapsula「Request unsuccessful」拦截页（非数据）。
   工具使用 PMN 文件页内联脚本的 `var BUCKET_URL = 'https://plantcyc-ftp.storage.googleapis.com'`；该页面只能以 `curl -k` 读取（证书过期），仅用于读出常量，数据请求仍走有效证书。
3. **不是整包下载**：581 个文件是 581 个 database；工具一次只取被查询的那一个，
   目录登记最大 14.9 MB（`avena_sativacyc`），并写本地 manifest（URL / HTTP / 字节 / sha256 / 许可）。
4. **一行是一组元组**：同一 pathway 重复出现；`NIL` 是上游空值，不是 0。
5. **无发布日期**：release 目录名 `PMN17_December2025` 与文件日期 `20261021` 并存，两者都记录，不推断发布日期。
