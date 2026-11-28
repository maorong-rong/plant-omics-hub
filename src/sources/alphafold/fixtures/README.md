# AlphaFold DB fixtures

采集日期：**2026-11-23**（Asia/Shanghai 15:36 前后；UTC 07:36）。采集方式：本机
`curl -sS -A 'plant-omics-mcp/0.1'` 匿名直连 `https://alphafold.ebi.ac.uk`，无 token / cookie。

共 **8 份**：6 份 JSON（带 `rawBody` 真采集件，计入 `test/fixtures-provenance.test.ts` 的
`FIXTURE_TOTAL`/`CAPTURED_COUNT`）+ 2 份 PDB/mmCIF **前缀裁剪件**（`.txt`，不属于 JSON fixture，
只供文件落盘测试；不是采集证据）。

每份 JSON 是 `{capture, rawBody, payload}` 包装：`rawBody` 是上游原体（逐字节），
`payload = JSON.parse(rawBody)`；`capture.sourceSha256` 对 `rawBody` 的 UTF-8 字节计算。

| 文件 | 真实 URL | HTTP | 字节 | 说明 |
|---|---|---|---|---|
| `prediction-p17839.json` | `/api/prediction/P17839` | 200 | 1,972 | 拟南芥 AGAMOUS；v6；1–252 aa；mean pLDDT 79.06；原体完整 |
| `prediction-p46290.json` | `/api/prediction/P46290` | 200 | 1,717 | 烟草 RPL31（`RL31_NICGU`）；v6；1–120 aa；原体完整 |
| `prediction-notfound.json` | `/api/prediction/P0ZZZ9` | 404 | 2 | 合法格式但未收录；正文恰好 `{}`（不是 200 空数组） |
| `prediction-bad-format.json` | `/api/prediction/NOTANACC` | 400 | 101 | `{"error":"Invalid identifier format. Please use a UniProt accession or a supported AlphaFold DB ID."}` |
| `confidence-p17839.json` | `/files/AF-P17839-F1-confidence_v6.json` | 200 | 3,452 | `residueNumber` + `confidenceScore`；content-type `application/octet-stream` |
| `confidence-p46290.json` | `/files/AF-P46290-F1-confidence_v6.json` | 200 | 1,621 | 同上，120 残基 |
| `pdb-trim.txt` | `/files/AF-P17839-F1-model_v6.pdb` | 200 | 168,884（原体） | **裁剪件**：只保留前 40 行 + `END`（3,244 B）；不当作采集证据 |
| `cif-trim.txt` | `/files/AF-P17839-F1-model_v6.cif` | 200 | 242,645（原体） | **裁剪件**：只保留前 40 行（993 B）；不当作采集证据 |

## 口径与限制

- **404 + `{}` 是本源的 not-found 形态**：P0ZZZ9、A0A0A0A0A0、isoform P46290-2 实测同形；
  非法的 `NOTANACC` 是 400 + `{"error":…}`，两者不能混。`src/core/state.ts` 只把前者记 `NO_DATA_CONFIRMED`。
- **200 + 空数组**没有在真实上游捕获到（未收录走 404 + `{}`）；测试里的 200 `[]` 是分类器反例，
  不是 fixture 文件。
- **文件主机没有 UA 会 403**（134 B HTML）：本仓所有请求都经 `core/http` 固定 UA；fixture 不保存 403 页面。
- 文件主机的 HEAD **没有** `content-length`；`x-goog-stored-content-length` 是 `x-goog-stored-content-encoding: gzip`
  对应的压缩对象长度（P17839 PDB 38,209 B / mmCIF 53,634 B）。GET 响应头写
  `x-guploader-response-body-transformations: gunzipped`，实测落盘 168,884 / 242,645 B；以 GET 字节与 sha256 为准。
- 没有保留完整的 168,884 B PDB / 242,645 B mmCIF 原体（体积大且不是解析证据）；两份 `.txt` 只用于
  文件落盘的文本形态测试，`test/fixtures-provenance.test.ts` 不会把它们算进实测覆盖。
