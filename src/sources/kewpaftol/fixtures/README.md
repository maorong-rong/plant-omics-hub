# Kew Tree of Life（PAFTOL）fixtures

抓取日期：**2026-11-22**（UTC 12:15 前后；Asia/Shanghai 20:15）。全部为匿名只读 `GET`，不含 token / cookie / 个人信息。
完整实测记录见 `runs/kewpaftol/` 与 PR 描述；抓取命令都是 `curl -sS`（文本/Newick/HTML）。

| 文件 | 真实 URL | 状态 / 字节 | 保留了什么 | 裁掉了什么 |
|---|---|---|---|---|
| `species-dir.html.json` | `https://sftp.kew.org/pub/treeoflife/current_release/tree/species/` | 200 / 1,330 B | Apache 目录索引原体全文（7 个 `.tree` 条目 + Last modified / Size 列） | 无（verbatim） |
| `gene-dir.html.json` | `https://sftp.kew.org/pub/treeoflife/current_release/tree/gene/` | 200 / 31,244 B | 目录索引原体全文（353 个 `<gene_id>.tree` 条目） | 无（verbatim） |
| `release-notes-4.0.json` | `https://sftp.kew.org/pub/treeoflife/current_release/kew_tree_of_life_release_notes_4.0.txt` | 200 / 10,415 B | 原体全文；`Licensing` 段（CC BY 4.0）与 `Citing us` 段（Baker et al. 2022） | 无（verbatim） |
| `family-tree.json` | `…/tree/species/treeoflife.4.0.family.tree` | 200 / 11,991 B | family 级 Newick 原体全文（424 个 `Order_Family` tip） | 无（verbatim） |
| `order-tree.json` | `…/tree/species/treeoflife.4.0.order.tree` | 200 / 1,040 B | order 级 Newick 原体全文（69 个 `Order` tip） | 无（verbatim） |
| `gene-manifest.json` | `https://sftp.kew.org/pub/treeoflife/current_release/gene_manifest.txt` | 200 / 33,955 B | 原体全文（353 行；Gene_ID / Exemplar_gene / Exemplar_species / Gene_database / Record_ID / Database_URL / In_tree） | 无（verbatim） |
| `species-tree-head.json` | `…/tree/species/treeoflife.4.0.tree` | 200 / 1,206,500 B | **前 8,192 字节真实前缀**（从文件开头原样截取；新ick 括号与首批 tip 标签） | 完整 1.2 MB 原体不入库；不能复算上游全文 sha256，故登记 `UNPROVEN`（真实切片、仅供解析回归） |
| `gene-tree-4471-head.json` | `…/tree/gene/4471.tree` | 200 / 1,281,711 B | **前 8,192 字节真实前缀** | 完整 1.28 MB 原体不入库；同上登记 `UNPROVEN` |

## 端点 → fixture 对照（AC-16）

| 端点 | fixture |
|---|---|
| `GET current_release/tree/species/`（目录索引） | `species-dir.html.json`（原体） |
| `GET current_release/tree/gene/`（目录索引） | `gene-dir.html.json`（原体） |
| `GET current_release/kew_tree_of_life_release_notes_4.0.txt` | `release-notes-4.0.json`（原体） |
| `GET current_release/tree/species/treeoflife.4.0.family.tree` | `family-tree.json`（原体） |
| `GET current_release/tree/species/treeoflife.4.0.order.tree` | `order-tree.json`（原体） |
| `GET current_release/gene_manifest.txt` | `gene-manifest.json`（原体） |
| `GET current_release/tree/species/treeoflife.4.0.tree` | `species-tree-head.json`（真实前缀，UNPROVEN） |
| `GET current_release/tree/gene/4471.tree` | `gene-tree-4471-head.json`（真实前缀，UNPROVEN） |

## 失败路径的 fixture 口径

- **502 / 429 / 200 空正文 / HTML 错误页 / 404**：不能按需让上游返回这些状态，仓库里**不伪造“已采集”的 fixture**。
  这些状态在 `test/kewpaftol.test.ts` 里用 `createFetcher` + `Response` 桩构造（真实共享层分类），
  断言 `data_state` 与可读错误；证据是测试输出，不冒充上游采集件。
- 本源**没有文档化的 not-found 哨兵，也没有业务空信封**：按 `src/core/state.ts` 的铁律，404 与 200 空形态只能是
  `AMBIGUOUS_NO_DATA`，不写「不存在」。AC-34/AC-36 的 `NO_DATA_CONFIRMED` / `NO_DATA_SENTINEL` 两态在本源不适用，
  不为了凑六态伪造哨兵。

## 关键事实（写进 manifest.caveats）

1. **tip 标签体系**：`<Order>_<Family>_<Genus>_<Species>_<Sequence_ID>`，基因树与物种树同构。
   `Sequence_ID` 可能是 SRA/ENA run（`ERR…`）、基因组 accession（如 `GCF_018294505.1`）或多次 run 的下划线拼接；
   **不是 taxon ID**，也不是任何物种的基因模型 ID。
2. **基因 ID 是泛物种概念**：`4471` 是 Angiosperms353 gene concept；`gene_manifest` 的
   `Exemplar_gene=D2HGDH`、`Exemplar_species=Arabidopsis thaliana`、`Record_ID=A0A654FW45`（UniProtKB）
   是 exemplar 记录，不是小麦/水稻的基因模型 ID。
3. **树规模（2026-11-22 实测）**：物种树 20,485 tips / 20,383 个 `genus_species` / 69 orders / 424 families；
   基因树 4471 16,594 tips / 16,512 个物种，**全部 tip 能在物种树里按完整标签找到**（gene_only=0）。
   release notes 写 64 orders / 417 families / 12,239 genera / 20,375 species，与解析口径不同（含裸子植物等），
   **不做换算**。
4. **支持值**：`treeoflife.4.0.tree` 节点标签是支持值；完整 `q1/q2/q3/f1/f2/f3/pp1/pp2/pp3/QC/EN`
   只在 `treeoflife.all_support_values.4.0.tree`。支持值不是置信区间，也没有分歧时间。
   **量纲不同**：物种树节点标签实测 0–1，基因树 4471 实测 0–100；不能跨树直接比阈值。
5. **版本锚**：`current_release/` + `kew_tree_of_life_release_notes_4.0.txt`（标题 “Release 4.0”）+
   文件名 `treeoflife.4.0.tree`。**release notes 未给发布日期**；目录 Last modified 是文件时间，不是发布日期。
6. **许可**：`Licensing` 段原文为 CC BY 4.0；`Citing us` 段要求引用
   Baker et al. 2022, Systematic Biology 71: 301–319, https://doi.org/10.1093/sysbio/syab035，并引用 release 编号。
   Kew 主站 Terms 页 2026-11-22 两次 Cloudflare 403（见 `docs/source-license-audit-2026-11-22/`），数据集之外的条款未读到。
