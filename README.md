# PlantOmics Hub

**A verifiable research data & download layer connecting AI assistants to 32 public plant omics databases.**

**面向植物组学研究者的可审计取数与下载数据层：让自然语言直达 32 个公开植物数据库，支持查询与本地下载落盘，每份结果自带版本锚与出处。**

[English](#english) · [简体中文](#简体中文) · [32-DB Data Atlas](#32-public-databases--8-omics-domains) · [Species Coverage](#species-coverage--readiness) · [Quick Start](#quick-start) · [现在支持什么](#现在支持什么)

## English

### Why PlantOmics Hub?

Public plant omics repositories are already rich, yet preparing a single gene-family, comparative-genomics, or functional study still forces researchers to bounce across 3–5 incompatible portals, reconcile drifting annotation releases, and check whether an empty result means biological absence or a silent identifier mismatch.

**PlantOmics Hub** (`plantomics-hub`) aggregates public APIs from plant omics databases into one standardized retrieval and download toolset with **two lightweight surfaces**:

1. **Standard MCP Server (`stdio` / HTTP)** — works directly inside Claude Code, Codex, Reasonix, and other MCP-compatible AI clients.

2. **DSH (DeepSeek Harness) Native Thin Plugin** — connects to the remote MCP service without mirroring upstream databases locally or on a server.

> [!IMPORTANT]
> **Core Principle:** Thin plugin + MCP service; **read-only access to public upstream APIs**, **built-in download tools for analysis-ready local files**, **zero server-side database mirroring**, and **never bypasses access controls**. Every query response and downloaded file carries explicit provenance (`manifest.json`, source, request parameters, assembly/version anchors, and SHA-256 checksums).

### What Researchers Gain

* **Query & Download Analysis-Ready Files in One Flow** — Retrieve and download reference annotations (`genes.gff`), protein/CDS sequences (`proteome.fa`, `cds.fa`), orthologous groups, expression matrices (`expression.tsv`), pathways, variation records, 3D structures, and literature metadata directly to your workspace alongside an auditable `manifest.json` with SHA-256 checksums.

* **Guardrails Against Silent Version & ID Drift** — Explicitly anchors assembly and annotation generations (for example, preventing hexaploid wheat `03G` IDs from returning false `n = 0` hits on `01G`/`02G` endpoints, or preventing unaligned row joins between `TGACv1` raw counts and `IWGSC 02G` TPM tables).

* **Strict Evidence-Tier Separation** — Keeps **experimental records** (e.g., PDBe crystal structures, curated annotations) clearly separated from **homology-inferred annotations** (e.g., Plant Reactome `isInferred=true`, transferred PPIs) and **computational predictions** (e.g., AlphaFold DB `pLDDT` confidence scores).

* **On-Demand Context Control** — Sessions start with only **2 resident meta tools** (`hub_find_sources`, `hub_status`) and load relevant domain tools on demand, keeping prompt context clean for scientific reasoning.

### 32 Public Databases · 8 Omics Domains

> Current source snapshot (`svc.32`): **32 sources / 117 tools** (2 resident meta tools + 115 domain tools). Authoritative counts are generated from the registry via `scripts/counts.mjs`.

| Omics Domain | Representative Public Sources | Research Readiness | Key Methodological Caveats |
| ----- | ----- | ----- | ----- |
| **1. Genomes, Assemblies & Pangenome** | Ensembl Plants, WheatOmics, WheatPanRef v1.3, Gramene, MaizeGDB, IC4R, GWH, Strawberry Data Hub (SDH), SCOD, NCBI BLAST, UniProt | ● Research-ready | Annotation releases differ across portals (e.g., wheat `01G`/`02G`/`03G` generations; coordinate shifts >1.3 Mb). Always retain version anchors. |
| **2. Gene Families & Orthologous Groups** | InterPro / Pfam, PANTHER, OrthoDB v13.0 (413 Viridiplantae), Ensembl Compara 116, WheatOmics OrthoFinder (106 Triticeae) | ● Research-ready | WheatOmics OrthoFinder covers Triticeae assemblies without explicit ortholog/paralog labels; cross-check with OrthoDB v13.0 and Compara 116. |
| **3. Phylogeny & Evolutionary Trees** | Kew PAFTOL (release 4.0, 20,485 tips), Open Tree of Life, WheatOmics Gene Trees | ● Research-ready | Provides reference species/gene tree topologies; publication-grade DTL reconciliation and $K_a/K_s$ rate tests should be computed locally from scratch. |
| **4. Transcriptomics & Co-expression** | Expression Atlas (GXA), WheatOmics (15-tissue matrix), BAR eFP, ATTED-II | ◐ Raw ready; align across portals | GXA wheat raw counts may use `TGACv1` while heatmap TPM uses `IWGSC 02G` (do not row-join blindly). Small 15-tissue sets are insufficient for stable WGCNA modules. |
| **5. GO, Enrichment & Pathways** | QuickGO, g:Profiler, Plant Reactome, PlantCyc, Planteome, JASPAR (1,745 plant motifs) | ● Ready (inferred flagged) | Plant Reactome is manually curated for rice only; all other taxa carry `isInferred=true`. Enrichment is statistical, not causal; always report background $N$. |
| **6. Variation, Phenotypes & GWAS** | 1001 Genomes (1,135 Arabidopsis), AraPheno, AraGWAS, WheatOmics VariantHub, T3/Wheat | ◐ Arabidopsis open; crop traits restricted | Public crop genotypes are far more open than phenotypes: T3/Wheat exposes 10,877 genotype profiles anonymously, while 836,624 phenotype observation units return `null` without credentials. |
| **7. Protein 3D Structures & Interactions** | PDBe (experimental), AlphaFold DB (predicted), STRING, ThaleMine | ◐ Experimental sparse; strict separation | Experimental plant structures are sparse (e.g., ~149 PDB entries vs. 136,740 wheat UniProt proteins). Wheat PPIs are largely homology-transferred and undirected; `pLDDT` is model confidence, not experimental truth. |
| **8. Literature & Metadata** | Europe PMC | ● Research-ready | Provides open abstracts, DOIs, and bibliographic metadata; conflicting benchmark counts across papers still require human verification. |

*For the complete 32-source registry, tier ratings (`T1`/`T2`/`T3`), and per-source caveats, see `docs/源登记表.md`.*

### Species Coverage & Readiness

Legend: **●** Direct empirical API support · **◐** Predicted / homology-inferred / partial alignment · **○** Upstream gap or authentication required

| Plant Clade | Genomes | Orthologs | Phylogeny | Expression | GO / Pathways | Variation / GWAS | 3D / PPI | Literature | Core Portals & Taxon Notes |
| ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- |
| **Bread Wheat** (*Triticum aestivum*, 6x) | ● | ● | ● | ● | ◐ | ○ | ◐ | ● | WheatOmics, WheatPanRef v1.3, Ensembl, GXA, T3/Wheat. Anchor `01G`/`02G`/`03G` IDs; anonymous T3 traits are `null`. |
| **Rice** (*Oryza sativa*) | ● | ● | ● | ● | ● | ◐ | ◐ | ● | IC4R, Ensembl, Gramene, Plant Reactome (sole curated plant taxon), QuickGO. Align MSU vs. RAP-DB IDs. |
| **Arabidopsis** (*Arabidopsis thaliana*) | ● | ● | ● | ● | ◐ | ● | ● | ● | ThaleMine, 1001 Genomes, AraPheno, AraGWAS, PDBe (2,852 structures), BAR eFP. Full open genotype ↔ phenotype ↔ GWAS loop. |
| **Maize** (*Zea mays*) | ● | ● | ● | ● | ◐ | ○ | ◐ | ● | MaizeGDB, Ensembl, Gramene, PlantCyc, GXA. Verify B73 v3/v4/v5 gene ID generations. |
| **Strawberry** (*F. vesca* 2x / *F. × ananassa* 8x) | ● | ● | ● | ◐ | ◐ | ○ | ◐ | ● | Strawberry Data Hub (SDH), Ensembl, OrthoDB. Upstream SDH occasionally returns HTTP 502; 35.4 GB upstream archive dumps are not mirrored. |
| **Sugarcane** (*Saccharum* spp.) | ● | ◐ | ● | ○ | ◐ | ○ | ◐ | ● | SCOD, OrthoDB, Kew PAFTOL. SCOD interval queries return genes only when fully enclosed in the coordinate window. |
| **Broad Horticulture & Plant Kingdom** (*Tomato, Grape, Peach, Barley...*) | ● | ● | ● | ◐ | ◐ | ○ | ◐ | ● | Ensembl Plants, OrthoDB v13.0, Kew PAFTOL, g:Profiler, GXA, AlphaFold DB. Audit per-species ID alignment before modeling. |

> [!NOTE]
> **Scope Honesty:** Individual reference portals list hundreds or thousands of taxa (e.g., OrthoDB Viridiplantae: 413 species; g:Profiler: 1,113; Kew PAFTOL: 20,485 tips). **Catalog totals do not imply uniform multi-omics coverage.** Multi-source cross-portal depth is currently strongest in wheat, rice, Arabidopsis, and maize.

### Representative Verified Use Cases

These reproducible workflows illustrate how PlantOmics Hub coordinates cross-portal retrieval while maintaining explicit evidence boundaries (positive controls / cross-species transfers, not claimed as novel biological discoveries):

* **Hexaploid Wheat Gene-Family Audit (`03G → 02G` Bridging):** Under fixed Pfam thresholds (`--cut_ga`), independent local analysis retrieved **302** wheat MADS-box members (preserving 36 `LC` models for traceability) and **294** WRKY members. Authoritative `03G → 02G` bridging via WheatPanRef v1.3 established **98.0% (250/255)** MIKC vs. M-type concordance across shared members, avoiding silent `n = 0` mismatches.

* **Cross-Species Workflow Transfer (Rice & Strawberry):** The same workflow reproduced **55** rice MADS-box members across independent runs and retrieved **86** (*F. vesca* 2x) and **241** (Camarosa 8x) strawberry members (with upstream SDH HTTP 502 instability explicitly documented).

* **Arabidopsis Open Variation-to-GWAS Loop:** Chains natural variation across **1,135** accessions (`1001 Genomes`) with `AraPheno`, `AraGWAS`, curated `ThaleMine` records, and `PDBe` experimental structures.

### Scientific Integrity & Capability Boundaries

| What PlantOmics Hub Guarantees | What It Explicitly Does NOT Do |
| ----- | ----- |
| ✅ **On-demand query & local download tools** for analysis-ready files (`proteome.fa`, `cds.fa`, `genes.gff`, `expression.tsv`), via read-only public upstream APIs. | ❌ **No server-side repository mirroring** — we do not mirror or re-host multi-gigabyte third-party database dumps (e.g., 35.4 GB raw archive repositories). |
| ✅ **Verifiable provenance** on every call and download (`manifest.json`, source, request, status, latency, timestamp, version anchors, and SHA-256 checksums). | ❌ **No user accounts or server-side query history** — stateless, lightweight data layer that does not store user logs remotely. |
| ✅ **Strict separation** of experimental assays, homology projections (`isInferred=true`), and predictions (`pLDDT`). | ❌ **No access-control bypass** — restricted breeding portals require users' own authorized access. |
| ✅ **On-demand tool loading** starting from 2 resident meta tools to minimize prompt overhead. | ❌ **No statistical-to-causal overclaiming** — GO enrichment and GWAS hits are statistical signals, not causal proof. |
| ✅ **Transparent disclosure** of upstream gaps and silent ID-generation caveats. | ❌ **No built-in charting/modeling monolith or local LLM hosting**, and no warranty over upstream database terms. |

### Quick Start

#### Option 1: MCP Clients (Claude Code / Codex / Reasonix)

Run with `npx` (requires Node.js; `plant-omics-mcp` is the stdio client bin):

```bash
npx -p plantomics-hub@latest plant-omics-mcp
```

```json
{
  "mcpServers": {
    "plantomics-hub": {
      "command": "npx",
      "args": ["-p", "plantomics-hub@latest", "plant-omics-mcp"]
    }
  }
}
```

#### Option 2: DSH (DeepSeek Harness) Native Thin Plugin

PlantOmics Hub is available as a lightweight **DSH native plugin** backed by the remote MCP service:

* Starts with 2 resident meta tools and expands domain tools on demand within the same turn.

* Supports both structured queries and local file downloads with complete provenance footnotes, version anchors, and `manifest.json`.

* See `market/` for the DSH plugin index and bilingual market card metadata.

### Counts Policy, Repository Map & License

* **Single Source of Truth for Counts:** Source counts (`scripts/counts.mjs --json`) reflect what is built in this repository; the self-contained landing page (`site/index.html`) carries a static snapshot of the same figures, refreshed by hand when counts change. Published counts (`scripts/counts.mjs --published`) reflect the published npm tarball installed by DSH market users. Minor lag between source and published counts is expected.

* **Repository Highlights:** `src/` (MCP server & source adapters), `site/` (zero-dependency, self-contained static landing page), `web/` (same-origin workbench), `market/` (DSH plugin index), `docs/` (`docs/源登记表.md` & audit records).

* **License:** Code is released under the [MIT License](LICENSE). All underlying biological records remain subject to the licensing terms and data-use policies of their respective upstream public databases.

---

## 简体中文

### 这是什么？

**PlantOmics Hub**（npm 包名 `plantomics-hub`）将国内外公开的植物组学数据库接口聚合成一套可审计、可调用的**科研取数与下载工具层**，提供**两个轻量化出口**：

1. **标准 MCP 服务（`stdio` / HTTP）** — 直接接入 Claude Code、Codex、Reasonix 等任意兼容 MCP 协议的 AI 客户端。

2. **DSH（DeepSeek Harness）原生薄插件** — 连接远程 MCP 服务，按需查询与下载分析文件，无需镜像庞大的第三方数据库。

> [!IMPORTANT]
> **核心定位：** 薄插件 + MCP 服务；**对上游仅只读调用公开接口，对本地提供按需下载工具；不镜像第三方大库、不绕过访问控制**。每次查询与下载落盘均附带完整出处尾注与 `manifest.json`（含数据源、请求参数、组装/注释版本锚与 SHA-256 校验值）。

### 站在植物组学研究者视角，它解决什么问题？

植物组学公共数据本身已经相当丰富，但完成一次基因家族鉴定、跨物种演化或功能注释研究，往往仍要在 3–5 个网页库之间反复下载、手工对表，还要小心隐蔽的「跨版本编号陷阱」。PlantOmics Hub 专注解决四件实实在在的取数痛点：

* **查询与下载一体落盘，告别跨站手工拼表**：用自然语言按需查询并直接调用下载工具，将参考注释（`genes.gff`）、蛋白/CDS 序列（`proteome.fa`、`cds.fa`）、同源组、表达矩阵（`expression.tsv`）、通路、变异记录、3D 结构与文献元数据落盘到本地目录，自动附带含版本锚与 SHA-256 的 `manifest.json`。

* **拦截静默的版本与编号错配**：显式锚定组装与注释版本——例如防止六倍体小麦 `03G` 编号直送 `01G`/`02G` 接口静默返回 `n = 0` 造成「假阴性」，或提醒 GXA 中 `TGACv1` raw counts 与 `IWGSC 02G` TPM 不可按行直接拼接。

* **强制区分实验实测、同源投影与模型预测**：将 **PDBe 实验结构**、**Plant Reactome 同源投影（`isInferred=true`）** 与 **AlphaFold DB 预测模型（`pLDDT` 置信度 ≠ 实验正确性）** 清晰分轨，避免写入论文时混淆证据层级。

* **按需展开控制上下文开销**：会话初始仅常驻 **2 个元工具**（`hub_find_sources`、`hub_status`），根据具体研究问题动态展开对应源工具，不把大量工具说明塞满模型上下文。

### 32 个公开数据库 · 八大科研数据版图

> 当前源码口径快照（`svc.32`）：**32 源 / 117 工具**（含 2 个常驻元工具与 115 个业务工具）。实际数字一律以注册表脚本 `scripts/counts.mjs` 输出为准。

| 组学数据板块 | 代表性公共数据库 | 当前研究就绪度 | 关键口径与排坑提示 |
| ----- | ----- | ----- | ----- |
| **1. 基因组、参考组装与泛基因组** | Ensembl Plants、WheatOmics、WheatPanRef v1.3、Gramene、MaizeGDB、IC4R、GWH、Strawberry Data Hub (SDH)、SCOD、NCBI BLAST、UniProt | ● 直接支撑研究 | 不同门户同一物种注释版本常有差异（如小麦 `01G`/`02G`/`03G` 代次、同一基因跨库坐标可差逾 1.3 Mb），跨库合并必须保留版本锚。 |
| **2. 基因家族与直系同源组** | InterPro / Pfam、PANTHER、OrthoDB v13.0（植物界 413 物种）、Ensembl Compara 116、WheatOmics OrthoFinder（106 麦族装配） | ● 直接支撑研究 | WheatOmics OrthoFinder 仅覆盖麦族装配且不直接输出直/旁系分类字段，跨科属分析建议结合 OrthoDB v13.0 与 Compara 116 互核。 |
| **3. 系统发育与物种演化树** | Kew PAFTOL（release 4.0，20,485 tips）、Open Tree of Life、WheatOmics Gene Trees | ● 直接支撑研究 | 提供权威物种树与基因树拓扑；论文级复制-丢失（DTL）调和与 $K_a/K_s$ 选择压力建议在本地冷启动重算。 |
| **4. 转录组表达谱与共表达** | Expression Atlas (GXA)、WheatOmics（15 组织矩阵）、BAR eFP、ATTED-II | ◐ 可取原始表，跨库需对齐 | GXA 部分小麦 raw counts 使用 `TGACv1` 而热图 TPM 使用 `IWGSC 02G`，不可按行硬拼；15 组织小样本不足以支撑稳健 WGCNA 共表达模块。 |
| **5. GO 注释、富集与代谢通路** | QuickGO、g:Profiler、Plant Reactome、PlantCyc、Planteome、JASPAR（1,745 植物 TF 矩阵） | ● 直接支撑（标注推断） | Plant Reactome **仅水稻为人工策展**，其余物种均为同源投影（`isInferred=true`）；GO 富集须声明背景基因数 $N$，且统计富集不等于因果证明。 |
| **6. 自然变异、表型与 GWAS** | 1001 Genomes（1,135 份拟南芥）、AraPheno、AraGWAS、WheatOmics VariantHub、T3/Wheat | ◐ 拟南芥闭环；作物表型受控 | 公共世界「基因型远比表型开放」：T3/Wheat 匿名可查 10,877 份基因型档案，但 836,624 条表型观测单元为 `null`；本项目不绕过任何访问控制。 |
| **7. 蛋白 3D 结构与互作网络** | PDBe（实验晶体结构）、AlphaFold DB（预测模型）、STRING、ThaleMine | ◐ 实验稀疏，严格分轨 | 植物实验结构稀疏（如小麦 136,740 条 UniProt 蛋白仅约 149 条 PDB 实验条目）；小麦 PPI 多为异源转移网络且无方向，`pLDDT` 不等同实验验证。 |
| **8. 科学文献与元数据** | Europe PMC | ● 直接支撑研究 | 检索公开文献摘要、DOI 与元数据，辅助基准核验；文献间口径冲突仍需研究者人工复核原文。 |

*完整 32 源清单、等级（`T1`/`T2`/`T3`）与各源实测盲区请查阅仓库内的 `docs/源登记表.md`。*

### 物种覆盖与研究就绪度矩阵

图例：**●** 实测直连公开接口 · **◐** 模型预测 / 同源投影 / 跨库需对齐 · **○** 上游缺口或需授权凭证

| 植物类群 | 基因组/组装 | 家族/同源 | 演化树 | 表达谱 | GO/通路 | 变异/GWAS | 3D/互作 | 文献 | 已打通核心源与物种注意事项 |
| ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- |
| **小麦**（*Triticum aestivum*，六倍体） | ● | ● | ● | ● | ◐ | ○ | ◐ | ● | WheatOmics、WheatPanRef v1.3、Ensembl、GXA、T3/Wheat。须锚定 `01G`/`02G`/`03G`；T3 匿名表型为 `null`。 |
| **水稻**（*Oryza sativa*） | ● | ● | ● | ● | ● | ◐ | ◐ | ● | IC4R、Ensembl、Gramene、Plant Reactome（唯一人工策展植物）、QuickGO。注意 MSU 与 RAP-DB 编号对齐。 |
| **拟南芥**（*Arabidopsis thaliana*） | ● | ● | ● | ● | ◐ | ● | ● | ● | ThaleMine、1001 Genomes、AraPheno、AraGWAS、PDBe（2,852 实验结构）、BAR eFP。可跑通完整公开变异↔表型↔GWAS 闭环。 |
| **玉米**（*Zea mays*） | ● | ● | ● | ● | ◐ | ○ | ◐ | ● | MaizeGDB、Ensembl、Gramene、PlantCyc、GXA。需核验 B73 v3/v4/v5 编号代次。 |
| **草莓**（*F. vesca* 2x / *F. × ananassa* 8x） | ● | ● | ● | ◐ | ◐ | ○ | ◐ | ● | Strawberry Data Hub (SDH)、Ensembl、OrthoDB。上游 SDH 偶发 HTTP 502；不镜像 35.4 GB 原始整库归档包。 |
| **甘蔗**（*Saccharum* spp.） | ● | ◐ | ● | ○ | ◐ | ○ | ◐ | ● | SCOD、OrthoDB、Kew PAFTOL。SCOD 区间查询仅返回整条基因完全落入区间内的记录。 |
| **广谱园艺与植物界**（番茄、葡萄、桃、大麦等） | ● | ● | ● | ◐ | ◐ | ○ | ◐ | ● | Ensembl Plants、OrthoDB v13.0、Kew PAFTOL、g:Profiler、GXA、AlphaFold DB。启动建模前应先核验单物种 ID 对齐率。 |

> [!NOTE]
> **透明声明：** 单个通用库自报目录可达数百至上千物种（如 OrthoDB 植物界 413 物种、g:Profiler 1,113 物种、Kew PAFTOL 20,485 个末端节点），但**目录规模绝不等于全物种全模态覆盖承诺**。目前多库深度串联最扎实的是小麦、水稻、拟南芥与玉米四类核心植物。

### 已核验的科研应用示例

以下示例用于说明 PlantOmics Hub 的跨库取数、下载落盘与版本治理能力（属文献阳性对照或流程迁移验证，不夸大为独立新生物学发现）：

* **六倍体小麦基因家族跨版本审计（`03G → 02G` 桥接）：** 固定 Pfam 阈值（`--cut_ga`）独立鉴定小麦 MADS-box **302** 个成员（原样保留 36 个 `LC` 模型供追溯）与 WRKY **294** 个成员；经 WheatPanRef v1.3 权威 `03G → 02G` 映射后，与文献共有 255 个成员的 MIKC / M-type 二分类一致率达 **98.0%（250/255）**，避免代次不匹配导致的假阴性。

* **跨物种迁移核验（水稻与草莓）：** 同一流程在水稻中跨独立运行稳定复现 **55** 个 MADS-box 成员；在二倍体野草莓（`86` 个）与八倍体栽培草莓（`241` 个）上验证跨倍性取数，同时如实记录上游 SDH 站点偶发 HTTP 502 风险。

* **拟南芥公开变异与 GWAS 闭环：** 串联 1001 Genomes（**1,135** 份自然种质）、AraPheno、AraGWAS、ThaleMine 策展记录与 PDBe 实验晶体结构。

### 能力边界与科学严谨性声明

| 我们明确做到 | 我们明确不做 / 不越界承诺 |
| ----- | ----- |
| ✅ **只读上游公开接口 + 提供本地下载工具**：支持按需查询，也支持将序列、注释、表达矩阵等分析文件下载到本地工作区。 | ❌ **不做服务端全库镜像**：不在服务端复制或托管动辄数十 GB 的第三方公共数据库整库归档（如 35.4 GB 原始下载包）。 |
| ✅ **结果与下载文件全程可追溯**：每次调用返回精简正文 + 完整出处尾注，本地下载自动生成含版本锚与 SHA-256 的 `manifest.json`。 | ❌ **不做账号体系与服务端历史留存**：无状态轻量数据层，不在服务端保存用户查询历史。 |
| ✅ **证据严格分轨**：明确标注实验实测、同源投影（`isInferred=true`）与算法预测（`pLDDT`）。 | ❌ **不绕过访问控制**：受控育种库（如 T3/Wheat 匿名 `null` 表型）须遵循上游授权规范。 |
| ✅ **按需展开省上下文**：初始仅 2 个元工具，减少无效工具声明占用。 | ❌ **不做因果过度推断**：GO 富集、GWAS 关联与小样本共表达均为统计结果，非因果证明。 |
| ✅ **如实披露上游盲区**：所有已知编号陷阱与覆盖缺口公开记入源登记表。 | ❌ **不做内置图表建模一体机或本地模型部署**，也不替上游数据库作使用条款承诺。 |

### 快速接入

#### 方式一：MCP 客户端（Claude Code / Codex / Reasonix）

一行命令直接启动（需本地已安装 Node.js；`plant-omics-mcp` 是 stdio 入口）：

```bash
npx -p plantomics-hub@latest plant-omics-mcp
```

```json
{
  "mcpServers": {
    "plantomics-hub": {
      "command": "npx",
      "args": ["-p", "plantomics-hub@latest", "plant-omics-mcp"]
    }
  }
}
```

#### 方式二：DSH（DeepSeek Harness）原生薄插件

以薄插件形态连接 PlantOmics Hub 远程 MCP 服务：

* 会话初始仅常驻 2 个元工具，按研究问题在同轮对话内按需展开所需工具。

* 支持在线查询与本地文件下载落盘，自动附带完整出处尾注与 `manifest.json`，便于直接对接本地统计与分析脚本。

* 插件市场索引与双语卡片文案见仓库 `market/` 目录。

### 口径说明、仓库结构与开源许可

* **两套口径互不混用**：仓库以 `scripts/counts.mjs --json` 为**源码口径**，从当前构建产物实测生成；`site/index.html` 是自包含静态页，其中数量是同一口径的人工同步快照；DSH 插件市场卡片（`market/`）展示**发布口径**，由 `scripts/counts.mjs --published` 按已发布 npm 包统计。两者因发布节奏存在短暂差异属正常现象。

* **核心目录**：`src/`（MCP 服务与源适配器）、`site/`（纯静态、自包含落地页）、`web/`（同源 Web 工作台）、`market/`（DSH 插件市场索引）、`docs/`（`docs/源登记表.md` 与核验记录）。

* **开源许可**：本仓库代码基于 [MIT License](LICENSE) 开源；各上游公开数据库的生物学数据版权、引用要求与使用条款归对应数据源所有，使用者须自行遵守。

---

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
<!-- counts:begin -->
> **当前源码口径：32 源、117 工具（含 2 个元工具）；默认会话下发 2 个元工具，其余 115 个业务工具按需展开。** 本块由 `npm run counts -- --write` 从 `dist/` 实测生成，勿手改；已发布包能装到什么另见 `npm run counts -- --published`（两者可以不同，发布滞后不是索引写错）。
<!-- counts:end -->

> 对外只提供两种接入方式（远端入口 / 本地 stdio），见下方「接入与开发」。0.7.x 及更早的 `dsh-plugin-plant-omics` 是旧形态，与本包不可同时启用。
>
> 已验证：源码离线检查、候选包构建与包内内容一致性、六源最小 HTTP MCP 回放（回放覆盖 6 个源，不等于全部源都有回放）、服务层安全反例。**未验证**：真实宿主装载新包、动态刷新、公网链路的端到端呼叫。npm 上已发布的版本以 `npm view plantomics-hub dist-tags.latest` 现查（本行不写死）；**包内实际数量以 `npm run counts -- --published` 现查，本行不写死**。源等级与实测以[源登记表](docs/源登记表.md)为准。

---

## 接入与开发 · Setup & Operations

### 接入（两种方式，二选一）

> 对外只提供这两种接入方式。本项目自己托管的那份实例属于内部实现，不是用户选项。
> 两种方式的工具名都带命名空间前缀（如 `mcp__plantomics-hub__wheatomics_search_known_genes`），输出末尾带出处尾注。

#### 方式一 · 零安装：连远端入口（推荐）

**入口** `https://datamcp.moilab.net/mcp`（Streamable HTTP），请求头带 `Authorization: Bearer <token>`。
**token 向维护者申请**（当前没有自助发放渠道）；没带或不对会得到 `401 {"error":"unauthorized"}`。
`GET /healthz` 免鉴权，返回 `{"status":"ok","version":"…","sources":32,"tools":117,"metaTools":2}`，可用来确认入口在线。其中 `tools` 是**目录**规模；默认会话实际下发多少看 `onDemand` 与 `defaultSessionTools` 两个字段。

**Claude Code**

```bash
claude mcp add --transport http plantomics-hub https://datamcp.moilab.net/mcp --header "Authorization: Bearer <token>"
```

**Codex**（`~/.codex/config.toml`）

```toml
[mcp_servers.plantomics-hub]
url = "https://datamcp.moilab.net/mcp"
bearer_token_env_var = "PLANTOMICS_HUB_TOKEN"
```

token 放环境变量 `PLANTOMICS_HUB_TOKEN`，不写进配置文件；Codex 会自己加 `Authorization: Bearer …`。

**DSH**：在宿主的 MCP 配置里加一条**远端入口**（不是装插件）——transport 选 `streamable-http`，地址同上，加请求头 `Authorization: Bearer <token>`。

**401 与 403 不是一回事**：401 = token 没带或不对；403 = 请求来源未被放行（`Origin` 不在白名单），用户侧遇到时先确认用的是 `https` 入口、请求头拼写完整。

#### 方式二 · 本地 stdio：数据不出本机

进程起在你自己的机器上，工具清单就是当前包那一版；适合不想让查询经过公网的人。

```bash
npx -p plantomics-hub@latest plant-omics-mcp
```

**Claude Code**

```bash
claude mcp add plant-omics -- npx -p plantomics-hub@latest plant-omics-mcp
```

**通用 JSON**（Codex / Reasonix / 其它客户端）

```json
{
  "mcpServers": {
    "plant-omics": {
      "command": "npx",
      "args": ["-p", "plantomics-hub@latest", "plant-omics-mcp"]
    }
  }
}
```

> 版本号要写**已发布版本**：先跑 `npm view plantomics-hub dist-tags.latest` 现查，而源码 `package.json` 可能已经更新；用未发布版本号会直接装不上。

#### 两种方式都支持：按请求只装你要的源

用请求头 `x-plantomics-sources`，值是逗号/分号/空白分隔的源 id。不带该头的请求行为与全集一致。

```bash
# 这条请求只看得到 icg 与 scod 的工具（外加 hub_* 元工具）
curl -s -X POST https://datamcp.moilab.net/mcp \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer <token>' \
  -H 'x-plantomics-sources: icg,scod' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

（方式二没有 HTTP 层，不涉及这个请求头；它按包内注册表全量提供工具。）

约定三条：

| 情况 | 行为 |
|---|---|
| 不带该头 / 头为空 | 与端点注册表一致（默认全集，行为不变） |
| 头里有**注册表没有**的 id | `400 invalid source subset`，`detail` 点名拼错的 id 并列出已登记源；**不许静默返回零工具** |
| 头里有**有但未启用**的 id | `400`，说明当前启用了哪些（服务端环境变量是上限，请求头只能选、不能扩张） |

**两条必须知道的性质**：

1. **这是上下文预算手段，不是权限隔离。** 无状态服务每条请求各自判断：同一客户端下一条请求不带这个头，
   照样拿到全集的全部工具。别把它当成"用户访问不到别的源"——要控访问权得另做鉴权设计。
2. **`initialize` 的 `instructions` 随子集变化，这是有意的。** 其中写明本次启用的源数与工具数，
   并提示"本请求只启用了部分源"。客户端若缓存握手结果，注意它只对那次请求成立。

**`/healthz` 始终报端点全集**，不受该头影响；工具清单以客户端实际收到的 `tools/list` 为准。

#### 前置环境

- **方式一**：不需要装 Node，也不需要 DSH；客户端需支持 Streamable HTTP。
- **方式二**：Node.js ≥ 20；客户端需能起本地 stdio 进程。
- 方式一需能访问 `https://datamcp.moilab.net`；方式二需能直连各数据库。
- 没有 API key 要求，但不保证各地区网络均可达。

### 升级与验证

- **方式一**：没有安装物，无所谓升级；能力以入口当时返回的 `/healthz` 与工具清单为准。
- **方式二**：换版本号即升级（`npx -p plantomics-hub@<version> plant-omics-mcp`）；回滚就是把命令改回旧版本，旧版本是否仍在 npm 上以 registry 为准。
- **验证一次真实调用**：让模型调 `gwh_assembly_lookup`（`entity=assembly`、`id=GWHAAAA00000000`）或 `icg_lookup`（`entity=species`、`id=ICG00115`），确认结果里带出处尾注；再问一个未被覆盖的问题，确认它如实说没有覆盖，而不是拿别的物种数据凑答案。
- 改完配置要重启客户端的 MCP 进程（方式二）或重新加载配置（方式一）；已开着的会话不会自动换工具清单。

### 开发

```bash
npm run typecheck   # 类型
npm test            # 单元 + MCP 协议测试（全离线，不联网）
npm run probe       # 可达性实测（联网；任一源失败则非零退出）
npm run stats       # 预算自检（全库只报数；订阅集 > 80 才非零退出）
npm run counts      # 数量事实（源/工具/逐源/构建信息；--json 出机器产物）
npm run doctor      # 装机快照自检（已装插件 vs 仓库构建，有实质漂移则非零退出）
npm run check       # typecheck + test + build + check:counts + check:site + check:wording + stats + check:contracts，提交前最低门槛
npm run check:wording # web/ 措辞闸（离线）：把 token 生命周期写成确定清除就非零退出
npm run check:market # 市场双闸（联网）：数量闸 + 措辞闸，任一道红都指出该改哪边
```

**数量与市场两道闸的分工**（都靠机器核，不靠人记得改）：

| 命令 | 联网 | 锁什么 | 什么时候跑 |
|---|---|---|---|
| `npm run check:counts` | 否 | README 标记块、逐源表格、`/healthz` 示例、**按需展开句（默认下发元工具数 / 可展开业务工具数 / 每次上限）**、三处预算常量 vs 本地 `dist` | 每次 `npm run check`（已内置） |
| `npm run check:contracts` | 否 | 默认集三处读数必须相等：`/catalog.budget.defaultSetTools` = `hub_status` 正文 = `tools/list` 条数；起临时回环服务走运行时接口，不读源码常量 | 每次 `npm run check`（已内置） |
| `npm run check:wording` | 否 | `web/` 里会误导安全判断的措辞：把「关闭标签页」写成确定清除即失败；README 与输入框提示必须同时有「通常会清除 + 恢复会话可能保留 + 点按钮」 | 每次 `npm run check`（已内置） |
| `npm run counts:published` | 是 | 市场描述的数量短语 vs **npm 上最新 tarball 的真实数量**（重下载、核 sha512） | 发布前后单独跑 |
| `npm run check:market` | 是 | 单一入口，两道都跑：**数字闸**（描述数量短语 vs npm 最新 tarball，含 sha512）＋**措辞闸**（`market/scripts/check-index.mjs`：文案逐字等于 `copy.json`、官方校验器、版本、图标）。任一道红都分别点名并给方向 | 发布前、改市场描述后；**刻意不进 `npm run check`** |

为什么市场要两道而不是一道：`counts:published` 只比数量短语，句中其他措辞不在它的判定范围（把「薄插件」改成「插件」它照样绿）；措辞由 `check-index.mjs` 与 `copy.json` 逐字比对来锁。**两道同绿才算市场描述被锁住**，命名单一入口就是为了不再靠人记两条命令。离线 `check` 里不放联网闸，否则没网就等于红灯。

`check:wording` 拦的不是文风，是**会误导安全判断的断言**：读者会按「关闭标签页即清除」判断风险，所以它必须在提交门槛上，而不是靠谁记得手动跑。这个闸第一次运行就拦下了作者自己文档里引用旧措辞的段落——能拦住作者，才说明它在工作。

`npm run build` 除了 `tsc`，还会跑 `scripts/build-client.mjs` 产出 **客户端半边** `dist/client/panel.js`：
它把包名（= 客户端模块 id）与构建期工具清单注入 `src/client/bundle.js`，并在构建期断言
「id 与包名一致、`exports["./client"]` 与 `dsh.client.platform` 已声明、产物语法正确」——
这三件错了在浏览器里的表现都是「装了但没入口」，很难查。清单与注册表漂移由 `test/client.test.ts` 兜住。

**`npm test` 里不许出现真实网络请求。** 上游是否活着由 `probe` 单独回答——两者的红必须能一眼分开。

#### `npm run doctor`：为什么需要它

DSH 装插件是**插件包解包后的物理拷贝**，不是软链。所以同一份代码同时存在两处：

| 你看到的 | 实际跑的是 |
|---|---|
| 会话里调工具 | 已装快照（`~/.dsh/profiles/<profile>/node_modules/…`） |
| `npm test` / `npm run probe` | 仓库 `dist/` |

两者一分叉，最危险的动作就是「改完代码 → 用工具调用验证 → 以为验过了」，而实际验的是旧拷贝
（§五：静默失效比报错危险）。`doctor` 把这个隐式风险变成随时可查的事实：

```bash
npm run build && npm run doctor     # 实质漂移 → 退出码 1
npm run doctor -- --allow-drift     # 明知未重装，只看报告 → 退出码 0
npm run doctor -- --json            # 机器可读
npm run doctor -- --installed <dir> # 指定临时 profile 或插件目录（干净安装验收用）
```

判定口径（2026-10-28 首次实跑后定）：

- **按当前包名 `plantomics-hub` 查**，旧包名 `dsh-plugin-plant-omics` 保留兼容；`--installed` 既可给
  profile 目录（含 `node_modules/plantomics-hub`），也可直接给插件目录（含 `package.json` + `dist/`）。
- **`.js` 先剥注释再比哈希**。只改注释或注释里的引用文字不算漂移——否则每次整理注释都亮红灯，红灯一多就会被 `--skip`。
- 只在一侧存在的文件、`.js` 实质内容不同 → 算漂移，退出码 1。
- **刻意不进 `npm run check`**：开发期未重装是常态，把常态做成红灯等于逼人跳过检查。

> **为什么不用软链省掉这一步？** desktop profile 由 pnpm 托管（`package.json` 里记本地包路径、
> lockfile 记 integrity），手工把 `node_modules/plantomics-hub` 换成软链有两个后果：
> ① 等于热更新，与本项目「攒一批再装」的做法相反；② pnpm 下次 install 按 lockfile 对账，
> 软链会被静默还原成拷贝。所以选择「不改变安装方式，但让差异可见」。

---

### 代理

本仓不内置代理实现。Node ≥ 24 可直接吃系统代理环境变量：

```bash
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7897 node dist/mcp/cli.js
```

（Windows PowerShell：`$env:NODE_USE_ENV_PROXY=1; $env:HTTPS_PROXY="http://127.0.0.1:7897"`）

---

### 只启用部分源

两种接入方式各有一个口子，按需选用：

- **远端入口（方式一）**：请求头 `x-plantomics-sources: wheatomics,gwh`，见上方「按请求只装你要的源」。
  只影响这一次请求的上下文预算，不是权限隔离。
- **本地 stdio（方式二）**：环境变量 `PLANTOMICS_SOURCES`。

```bash
PLANTOMICS_SOURCES=wheatomics npx -p plantomics-hub@latest plant-omics-mcp
```

⚠️ 写错源 id 会**直接报错并列出可用源**，不会静默变成「零工具」。这个取舍是刻意的：
「装上了但什么都没出现」是最难查的失效。

---

### raw 与隐私边界

`ToolResult.raw` 不进入 MCP/DSH 模型上下文。WheatOmics/Strawberry 保留上游结构；GWH/ICG 的 raw 是源级白名单投影，不是原始响应，也不承诺完整字段或条目。两源对已识别联系人键及邮箱模式做删除/省略，邮箱字符串在投影中置 null；无标签电话、微信及自由文本人名不在自动检查范围，不能视为全面脱敏保证。

### 已知限制

- **上游会间歇性挂。** 2026-10-27 实测：WheatOmics 静态首页 200，而 `/api/*` 在 22:12 之后全部 503（上游网关返回）。工具会按 `Retry-After` 退避重试（单次调用总时长上限 45 s），但**不能保证每次都成功**。
- **只读。** 不提供任何提交/上传/写库能力。
- **不绕过访问控制。** 需要过 Cloudflare 或登录的源，只登记不实现（见 `docs/源登记表.md` 的 T3 段）。
- **不做数据镜像。** 要批量下载数据，请回各自的科研项目按那边规则走。
- **真实 DSH 会话已验收（HTTP 出口）。** 2026-11-13 用真实 DSH（`0.2.1-rc.5`）会话验收了「默认 2 元工具 → `hub_find_sources` 展开 → 宿主收到 `tools/list_changed` 重拉 → 模型当轮调通新工具」这条链路，对照组（不发通知）调不动。证据与逐轮记录见 `docs/architecture/按需展开-2026-11-13/`（私有仓记录，未公开）。stdio 与第三方客户端未在本次验收范围内。
- **检索层是「发现 + 按需展开」的入口（已实现）。** `hub_find_sources` / `hub_status` 按「明确不做 → 意图 → 物种 → 方向」四道门给候选源与工具名，未命中时如实说没有覆盖。默认会话只下发 2 个元工具，其余 115 个业务工具按需展开（每次 ≤ 5，会话累计硬上限 80 / 软建议 40）；要静态装齐，用 `x-plantomics-sources` 或 `PLANTOMICS_SOURCES` 显式订阅（订阅集上限 80 个）
- **侧边栏面板是静态清单。** 只显示构建时的源/工具/盲区，不显示探活或调用统计，也不反映运行时的 `sources` 子集配置；它不能用来判断上游是否可用。
- **上游限流。** Strawberry Data Hub 的公开额度是 120 请求/分钟（导出 12/分钟），超出返 429 带 `Retry-After`。本仓不内置全局限流器，密集调用需自行节流。
- **工具输出里的上游文本按数据处理。** 数据库内容可能包含看起来像指令的文字，本仓不做过滤；请在客户端侧把工具输出当数据、不当指令。

---

### 兼容性

| 依赖 | 验过的版本 | 说明 |
|---|---|---|
| DeepSeek Harness | **44.7.0** | 插件加载契约（`name`/`inject`/`apply`、`ctx.inject(['tools'])`、`cordis.patch.yml` 的 `insert`）按此版本核对；dsh 仍在快速迭代，升级后请先跑 `npm run check` 再装 |
| Node.js | ≥ 20（本机 24.14.0） | 用到全局 `fetch`、`AbortController` |
| `@modelcontextprotocol/sdk` | 1.32.x | 只用低层 `Server`，不用 `McpServer`，故对 zod 版本不敏感 |

⚠️ dsh 对 `cordis.patch.yml` 里**未知的 `name` 是静默跳过**的。升级 dsh 后若工具消失，
第一件事是核对 `name` 与安装后的包名是否仍一致。

侧边栏入口同理：它依赖宿主的 `sidebar.footer.action` 槽位与 `react` / `react-dom` 平台模块表
（按本机已装 `@deepseek-ai/dsh-client-ui-sidebar` 的实际声明核对，2026-10-28）。宿主升级若改了槽位名，
表现是**入口静默消失而工具还在**——先看 `dist/client/panel.js` 是否仍随包安装，再查槽位声明。

---

### 加一个源

照 [`docs/新增一个源.md`](docs/新增一个源.md) 的清单做。核心是三步：**实测定级 → 按实际能力写 manifest 与意图级工具（数量规则见新增源指引） → 抓 fixture 写离线测试**。

---

### 引用

若本工具对你有帮助，引用信息见 [`CITATION.cff`](CITATION.cff)。正式发表前请以仓库最新版本号为准。

设计取舍（为什么不用 zod、为什么单包、为什么输出要有界等）见 [`docs/架构.md`](docs/架构.md)——
这部分是给"应用笔记 / 论文方法节"准备的素材，不只是给开发者看的。


### 迁移提示：长请求先拒绝，不省略出处

完整实际URL（含编码后的所有参数）及本地呈现选项合计超过1536 UTF-8字节时，工具在联网前明确拒绝；尾注预留2560B，正文最多1408B。已发布WheatOmics参数名、类型、名义ID数量上限不改，但达到数量上限并不保证能满足字节预算。

例如一次200个长转录本ID的换算可能不再接受：请按原顺序拆成更小批次（如先试10个），若仍超预算继续减小；中文筛选按URL编码后字节计算。不要通过删掉species/version等消歧参数绕过预算。新错误属于兼容性收紧，不能把它当上游无记录。返回完整请求的错误已分别验证MCP文本和DSH工具错误（离线装配，不等同宿主会话）。


---

## 工具清单

| 工具 | 用途 |
|---|---|
| `wheatomics_search_known_genes` | 在小麦「已克隆功能基因」库里模糊搜索（基因 ID / 名称 / 性状 / DOI） |
| `wheatomics_gene_detail` | 按基因 ID 取标准化详情（位置、蛋白长度/分子量/等电点、功能注释、JBrowse 链接） |
| `wheatomics_expression_projects` | 列出表达谱项目，按 group 汇总，可按关键词筛具体项目 |
| `wheatomics_expression_query` | 查基因在指定项目里的表达量：**均值 ± 标准差**；条件 ≤20 个时全部列出，可用 `condition` 精确看某类、`top` 控制条数；**正文只给摘要，完整矩阵（行=基因、列=条件、逐点 mean/std/status）在 `structuredContent`**；`status` 区分 measured / zero_or_unmeasured（0 与「未测量」上游不区分，按未知）/ missing |
| `wheatomics_search_papers` | 检索小麦族文献元数据（关键词 / 条数 / `sinceDays` 时间窗） |
| `wheatomics_convert_gene_ids` | 基因 ID 跨注释版本换算，统一转成上游所称的 02G（IWGSC v1.1）格式；给 `gene_version` 走 ID 表（MIPS/TGACv1/IWGSCv1），**不给则走 `/api/genes/resolve` 逐 ID 解析**（03G/02G→02G，上限 20 个；01G 转录本自动回退 IWGSCv1_result）；**只是 ID 表映射，不等于确认了组装版本**；上游无 02G→01G 端点（标未知，不推算） |
| `wheatomics_sequence` | 按基因 ID 取基因或蛋白序列的**一个本地分块**；不接区间、不覆盖全植物；同 ID 完全相同的 FASTA 去重、不同记录报错不拼接；`offset` 是去重后单条序列的**本地 1 起位置，不是基因组坐标**；只有已验证的 by-gene JSON 404 才判"本次未找到" |
| `wheatomics_gene_annotation` | 按 **Pfam 结构域编号**（如 `PF00319`）查注释，只查默认注释表；不是按基因 ID 查详情，不覆盖区间注释或全植物；**坐标单位是 Mb**；本地裁剪并报总数与展示数，不是上游分页 |
| `wheatomics_cross_species_homologs` | 按基因 ID 查小麦/水稻/拟南芥同源基因；**不区分直系与旁系**（上游无该字段），`max_targets` 是**每物种**上限；每条命中的 gene id/species/identity/E-value 逐字段进 `structuredContent`，正文表格作摘要 |
| `wheatomics_variant_datasets` | 列出变异数据集及 `genome_concordant` 标志；该标志未知时显示"未知"，不替上游推断 |
| `wheatomics_variant_query` | 按区间查变异：`dataset` + `region`（**单个字符串** `chrom:start-end`，闭区间两端都含）；**`total=0` 不代表该区间没有变异**，正文会提示先确认数据集 `genome_concordant`；上游未给 `total` 时按结构漂移报错、不当作 0 条；返回的 `dataset` 与请求不符会拒绝展示；**计数分三层 + 两个缺口**：`命中 M 条；本次取回 R 条；正文展示 N 条`，缺口一「另有 X 条（本页内）未展示」（可减小 `limit` 或缩小区间，恒等式 `展示 + 本页未展示 = 本次取回`）、缺口二「另有 Y 条未取回」（`limit` 未到 100 时可调大，否则只能缩小区间，恒等式 `本次取回 + 未取回 = 命中`）；**两个缺口不许合并成一句「另有 N 条」**；正文展示数必须等于表格实际行数；`limit` 入参**保持 1–100 不变**（上游默认 200、上限 5000），体积由**输出侧** 1208 B 字节闸保证；**本仓不暴露 offset**（上游支持分页）、**也不按变异 ID 查**（上游全表扫描约 19 s，归因本仓不是上游缺陷） |
| `wheatomics_synteny` | 按区间（`chr:start-end`，bp）或单基因查小麦与硬粒/野生二粒/乌拉尔图/节节麦的共线；**默认表 `CSsymaptbl` 按 01G 编号索引**：实测 02G 单基因回 count=0、同区间 01G 可查到，正文判明是编号代次而非"必须用区间"；正文展示前 N 条，完整记录在 structuredContent；对照物种**只有基因 ID、上游未给 bp 坐标**（`counterpart_coordinates.status=unknown`，不推算） |
| `wheatomics_ppi` | 查小麦 PPI 边：`table=PPI_poppin`（水稻网络转移，含 `rice_pair`/`supporting_edges`/identity）或 `PPI_result`（CF-MS 复合物图，输入需 `.1` 后缀）；**按 `batch_size`（默认 10，实测 10 个/批约 16 s、20 个/批 44.8 s 会撞 45 s 上限）分批查询后按边去重合并**，逐批耗时/失败批次见正文与 `structuredContent.batches`（部分失败标 partial）；正文摘要前 N 条、完整边进 structuredContent；0 条不等于没有互作 |
| `wheatomics_regulatory` | 查小麦基因调控区汇总（motif 命中数/motif 数/最小 p 值/组装版本）；坐标是上游 0-based 命名；**传 `hit_limit` 时再用 `/hits` 取 motif→target 明细**（motif id/名称/来源通道 motif_source/坐标/链/p 值/匹配序列），汇总计数不变 |
| `wheatomics_enrichment` | 对一组小麦基因做 GO（`mode=go`）或 KEGG（`mode=kegg`）富集（超几何 + BH FDR）；**POST 端点**；GO 4 基因实测 32.5 s、20 基因 33–39 s，默认 45 s 单次超时不重试、可 `timeout_ms` 下调；**`include_gene_hits=true` 时逐条目回查 `/go/genes` 或 `/kegg/genes`**，给出「哪些送检基因命中该条目」；**p/BH 全为上游原值，不重算、不拼 padj**；正文展示 padj 最小的前 N 条，完整结果在 structuredContent |
| `strawberry_catalog` | 目录发现：模块、装配和限流；`module`仅本地过滤，不代表已支持所有目录模块 |
| `strawberry_gene_lookup` | `geneId`精确查询；可选`species`/`version`消歧；`includeSequence=true`仅显示最多120 aa的**非完整蛋白前缀**，不能用于完整序列分析 |
| `strawberry_expression` | 草莓组织表达：`geneId`、可选`dataset`/`top`；保留响应原单位batch-corrected TPM，不跨数据集比较 |
| `strawberry_synteny` | `geneId`、`sourceAssembly`、`targetAssembly`查询共线块；`maxBlocks`控制展示，不将共线解释为功能等价 |
| `strawberry_tf_members` | 至少给`family`/`species`/`assembly`/`type`一个筛选；`page`/`pageSize`分页，分别报告total/返回数/展示数；release未声明则未知 |
| `gwh_assembly_lookup` | `entity=genome/assembly` + 精确 `id`，取基因组或GWH组装；下载路径不代表已验证可下载 |
| `gwh_project_sample_lookup` | `entity=project/sample` + PRJCA/SAMC；项目与样本为平行入口，不提供关联样本列表 |
| `icg_lookup` | 显式 `entity=species/project/gene/publication` + `id`；逐层取研究、完整引物或题录，预算不足整块省略 |
| `icg_species_list` | `offset`/`limit` 分页浏览目录，不能按名称搜索；本次返回条数不等于全库总数 |
| `ic4r_gene` | `locus` 精确查粳稻基因（同义词、MSU/RAP-DB accession、位置）；`locus` 是基因 ID 空间，与 circRNA/lncRNA 不通用；只有 locus 不确定时，先用 `ic4r_gene_list` 按染色体浏览取 ID |
| `ic4r_annotation` | `locus` 取功能注释，按类别分组；`[]` 只表示本次未返回注释，不是“该基因没有注释” |
| `ic4r_circrna` | `accession`（`…Circ…`）取 circRNA；序列默认整条展示，超 4 KB 预算整条省略 |
| `ic4r_lncrna` | `accession`（`…Lnc…`，可带 `.1` 后缀）取 lncRNA；唯一实测 1,639 bp 序列默认不展示，是预算结果，不是上游没有序列 |
| `ic4r_id_convert` | IC4R `locus` → MSU / RAP-DB 映射；只承诺已测方向，反向未测 |
| `ic4r_bulk_download` | 下载 IC4R 官方整文件（`dataset=protein/gff/cds`）到本地缓存并回 manifest；正文不含序列；缓存命中只 HEAD 校验，`refresh=true` 强制重下；条数/字节对不上标 partial |
| `gramene_search` | 自由文本 `q` 全文检索，返回上游 `numFound` 与本次返回条数；只能全文检索，不能按字段过滤 |
| `gramene_gene` | `ids` 精确文档 ID 取基因（名称/描述/类型/物种/位置）；可选 `include_structure=true` 附带外显子坐标（start/end，**相对基因模型起点、不是染色体坐标**；上游有 strand/phase 时一并给出）与功能域起止（name/description/aa start/end），正文每类最多 8 条并写明「共 X 条，已展示 Y 条」，完整结构（未截断）走 `structuredContent`；默认关闭，输出不变；原始 8.5 KB 含 xrefs，工具只给裁剪字段 |
| `gramene_expression` | `ids` 取差异表达：每实验 p_value/l2fc，最多 3 实验×2 比较；不做显著性判定 |
| `gramene_taxonomy` | 数字 taxid 取分类单元；前导零按数值归一；单值也按数组语义重复发送（规避上游 400） |
| `scod_genome_list` | 列出甘蔗基因组目录（14 个材料）；裸数组响应，与基因接口的信封不同 |
| `scod_gene_region` | 按 `genome_id`+`chrom`+`pos_start`+`pos_end` 查基因；**返回完全落在区间内的基因**（跨界的不会返回），服务端分页且**本地限制 `length ≤ 50`**；0 条不等于该位置没有基因 |
| `ic4r_gene_list` | `chromosome`（仅页面给出的 1–12/`Sy`/`Un`，本仓白名单）+ `start`/`length`（本仓上限 50，上游上限未测）分页列 locus；报 `recordsTotal` 与本次返回条数 |
| `ensemblplants_lookup_gene` | 按 `species`（白名单四物种）+ `symbol` 或 `id` 定位单个基因，给 `id`/`assembly_name`/`description`/位置等；**上游用 HTTP 400 表达"未找到"**，本仓按端点+请求身份+完整原体三重锚定才判未找到，未知形态一律报错、不归空；玉米旧编号（`Zm00001d…`，B73 v4）在本源查不到，正文会带当前组装名 NAM-5.0 |
| `ensemblplants_sequence` | 按 `species`+`id` 取序列（`type` 本批**只开 `genomic`**；`cdna`/`cds`/`protein` 与多序列结构未实测，故未开放）；给出实际序列或明示截断与完整长度；物种逐条核验，任一条不符整次拒答 |
| `ensemblplants_xrefs` | 按 `species`+`id`（或 `symbol`）取外部 ID 映射；数组本身可能不含物种字段，故同一请求内先 `lookup` 核验物种与 ID 一致性；空数组只表示本次未返回映射，不代表该基因没有对应记录 |
| `ensemblplants_homology` | 按 `species`+`id` 查同源基因；上游整包实测 643,943 B / 263 条 / 27.6 s，本仓**按目标物种裁剪**、正文每物种 ≤10 条；目标物种目前只开放拟南芥（G5 实测方向：水稻→拟南芥）；每条含 `type`/目标基因/`perc_id`/`perc_pos`/`dn_ds`，完整记录在 structuredContent |
| `ensemblplants_reference_proteome` | 下载 Ensembl Plants 参考蛋白整文件（`species` + 可选 `assembly`/`release`）：release 57 的拟南芥 TAIR10（48,321 条）/ 水稻 IRGSP-1.0（42,582 条）有内置条数基线；落盘 + manifest（路径/条数/sha256/md5/耗时），序列不进正文；截断或坏 gzip 直接报错，条数/字节/md5 与基线不符标 partial |
| `string_resolve_ids` | 把基因名/标识符解析成 STRING ID（**必须给 `species`**：不传时上游会跨物种乱解析，实测 `FT` 会落到小鼠）；返回 `stringId`、taxon 与首选名 |
| `string_interaction_partners` | 按已解析的 STRING ID 取互作伙伴与 `score`；`score` 缺失显示「未提供」，不倒成 0；记录必须回显并绑定请求的 ID，不符整次拒答 |
| `uniprot_search_proteins` | 按 `organism_id`（3702 拟南芥 / 4565 小麦 / 39947 水稻 / 4577 玉米，只开这四个已实测物种）+ `gene` 或 `accession` 检索蛋白条目：accession、基因名、蛋白名、氨基酸长度、`entryType` 已审/未审；**同一基因常多条，不替用户挑一条**；不返回序列本体、不做比对、不接 POST 的 `idmapping`、不分页 |
| `uniprot_get_entry` | 按精确 accession（6–10 位）取单条：条目类型、蛋白名、基因名、氨基酸长度、物种、关键词、是否有序列；不返回序列本体；**上游 404 表示没有此条目，不是源坏了** |
| `interpro_get_hmm` | 按 Pfam accession 取 HMM 域模型：`PF00319` 与 `PF00319.25` 都接受，返回 HMM 正文 + md5 + InterPro 版本 + 取数时间；HMM 二进制上游 gzip，解压后放 `structuredContent.hmm`（几十 KB 不进正文预算）；缓存命中不联网，`refresh=true` 强制重取 |
| `gxa_list_experiments` | 按物种检索 Expression Atlas 实验（本仓只实测小麦 18 个）：accession、assay 数、assay group×重复、更新日期、标题；`include_groups=true` 对每个命中实验多取一次详情（最多 12 个），其余标“未查”；列表的 `numberOfAssays` 不是重复数 |
| `gxa_expression_matrix` | 下载一个 GXA 实验的矩阵到本地并写 manifest（源/请求/HTTP/时间/字节/sha256/行列/格式/ID 体系）：`raw_counts` 是 sample-level 整数计数；`tpm`/`fpkm` 是 assay-group 级（g1…g7），**不是 per-sample**；默认缓存 `~/.cache/plantomics/gxa/<accession>/`，`refresh=true` 强制重下；不计算表达量、不做标准化 |
| `gxa_annotate_samples` | 读实验 `configuration.xml` 的 assay_groups：assay→group→生物学重复/技术重复；技术重复（如 E-MTAB-2137 的 g2 t1/t2）合并为同一生物学重复，因此“7 组×4 重复”与 30 assay 同时对得上；不返回表达值 |
| `kewpaftol_tree_list` | 列 Kew PAFTOL release 4.0 的树文件：species / family / order 级静态 Newick，或 353 个基因树（Angiosperms353 gene ID + exemplar 基因/物种 + 是否进树）；`keyword` 只做本地子串过滤；目录 Size 是 Apache 列表的 1K 取整值，不是 `Content-Length`；不下载树正文 |
| `kewpaftol_tree_get` | 取一棵树（species / family / order / gene）到本地并写 manifest（URL/状态/字节/sha256/取数时刻/许可/引用），只回摘要：tips、物种、order/family、支持值范围、tip 样例；`contains` 在 tip 标签里做本地定位（如 `Triticum_aestivum`）；species 级 `variant` 只开 main / support_values / wastral；正文不含 Newick，超 8 MB 拒收而不截断 |
| `kewpaftol_tree_annotate` | 读 release notes：release 4.0 与依据、发布日期（上游未声明）、许可 CC BY 4.0、署名（Baker et al. 2022 + release 编号）、tip 标签与支持值口径；可选按 level/gene_id 给出该文件在目录里的 Size / Last modified（文件时间，不是发布日期） |
| `kewpaftol_tree_taxon_overlap` | 把一棵基因树与 release 4.0 物种树按完整 tip 标签对齐：两侧 tips/物种/order/family、matched / gene_only / species_only、指定物种（默认小麦）两侧 tip 数、≤5 个只在基因树的标签；是标本/序列级对齐，不是基因模型级，也不做拓扑比较（RF/quartet） |
| `plantreactome_species` | 列 Plant Reactome 物种目录（实测 145 条）：taxId / 学名 / 缩写，本地子串过滤 + 分页；`include_pathway_counts=true` 时为 ≤5 个物种取 `/data/schema/Pathway/count`，不默认扇出 145 次 |
| `plantreactome_pathways` | 按物种列通路：不给 `query` 返回 top-level（水稻 6 条），给 `query` 走上游检索（`types=Pathway`，可分页）；每行标 curated / projected，并给出该物种通路总数（水稻 351 / 全库 38,680）；只列通路，不展开反应与基因 |
| `plantreactome_pathway` | 取单个通路/事件的层级与成员：事件类型计数/深度、直接子事件、参与者基因；query/hierarchy/participants 落盘并写 manifest（URL/状态/字节/sha256/时刻/许可/Version 24）。`isInferred=true` 的投影通路明确标 projected；直接子事件 >40 不展开参与者（上游 top-level participants 极慢） |
| `plantreactome_gene_pathways` | 基因→通路：`gene_id` 只支持水稻 UniProt / RAP-DB / MSU / 基因名（检索命中后回读 referenceEntities 核实，不隐式映射）；其他物种用 `entity_id`（R-ZMA-… 等实体 stId）直接反查；投影通路标 projected。0 条不等于该基因不参与任何通路 |
| `jaspar_motifs` | 在 JASPAR 植物组按物种（拉丁名或 tax_id）/ TF 名 / class / family 检索 TF 结合矩阵：matrix_id、名称、集合、版本与总数，支持分页；列表端点不含家族/物种/长度，`include_details=true` 时对当页最多 10 条再取详情补齐；`version=latest` 每个 base_id 只留一条；**motif 不是调控关系**，也不带物种基因模型 ID |
| `jaspar_motif` | 取单个 JASPAR 矩阵详情：PFM 计数、IUPAC 共识、长度、TF class/family、物种、PubMed、UniProt、矩阵版本与 release 锚；`matrix_id` 可用 `MA0570`（base，取最新版）或 `MA0570.3`；完整响应内容（解析后的 JSON，PFM 计数归一）与请求/上游 body sha256 落成溯源信封，正文只给摘要；不存在的编号是通用 404，不能当作「该 motif 不存在」 |
| `jaspar_tf_family` | 按 TF class / family（至少给一个，上游子串匹配）列植物组里有矩阵的 TF 成员与 matrix_id：命中矩阵数、不同 TF 名数、成员表；成员 = 有矩阵的 TF 名，不代表该家族全部基因；宽家族按 `max_matrices` 截断聚合并明说只统计已取部分 |
| `alphafold_model` | 按 UniProt accession / 模型 ID 取 AlphaFold DB **预测**模型元数据：`latestVersion`（实测 v6）/`allVersions`、`sequenceStart–sequenceEnd`（多 fragment 时逐条列出，不把单条当全长）、平均 pLDDT、四档 pLDDT 占比、PDB/mmCIF/逐残基 pLDDT URL；404 + `{}` 是已实测的“无预测”，不写成“该蛋白无结构”；不返回实验结构的 PDB ID/分辨率 |
| `alphafold_confidence` | 逐残基 pLDDT 分段：整体均值/最小/最大、四档占比、按 `window`（默认 50，10–500）聚合后平均最低的 5 个窗口、连续 `<70`/`<50` 的残基区段；可选 `start`/`end`；多 fragment 需指定 `fragment`。pLDDT 是置信度不是正确性；不做结构域自动切分/叠合/RMSD |
| `alphafold_file` | 把预测结构文件（`pdb`/`mmcif`）落到 `~/.cache/plantomics/alphafold/`，返回路径/字节/sha256/模型版本与 manifest（URL/状态/时刻/许可/版本）；命中且 sha256 复核通过则不重下，`refresh=true` 强制重下；单文件默认/最大 100 MB，超限拒收；PDB/mmCIF 正文不进上下文；不支持 bcif |
| `quickgo_annotations` | 按 UniProt `geneProductId` 和/或 NCBI `taxonId`（可再按 `goId`、`qualifier`）查 GO 注释：逐条给 GO term、aspect、evidence code（含 ECO）、qualifier、reference、taxon、assignedBy；证据码按实验 / IEA / 其它计算 / 作者声明分列。**注释 ≠ 富集**；IEA 不是实验证据；qualifier 原样保留；`page` 从 1 起、`limit` ≤100；完整一页明细落盘 |
| `quickgo_term` | 取单个 GO term 的定义、aspect、直接父级（graph 直接边）与直接子级、同义词、secondaryIds、obsolete/替代状态（obsolete 给 replacements）；只描述 term 本体，不列基因产物；无效 GO id 是 200 + 空 results，不写成“该 term 不存在” |
| `quickgo_term_genes` | 给 GO term + taxon，列被注释的 UniProt 基因产物（含 symbol、qualifier、assignedBy），并按 evidence code 汇总**本页**计数；分页 `page` 从 1、`limit` ≤100；**只给注释，不做富集统计**；IEA 不是实验证据；0 条不等于该 term 在所有物种都没有注释 |
| `bar_search` | 用 Gaia 把基因名/别名/ID 解析成跨物种 locus（物种、locus、geneid、别名）；404 `Nothing found` 只表示本次无别名匹配，不是“基因不存在” |
| `bar_expression_datasets` | 列某物种的 eFP/微阵列数据集目录（view → database，实测 14 个物种有目录）；非拟南芥微阵列数据集多要求探针号，BAR 没有公开的 gene→probe API |
| `bar_expression` | 取单基因在某 eFP dataset 的样本级表达值（记录数、范围、中位数、最高/最低样本）；**值是数据集内处理后信号，不是 raw counts**；API 不暴露 mode/归一化，跨数据集/物种不可比；空记录不写成“不表达” |
| `bar_interactions` | 按基因取互作：拟南芥走 AIV 2.0 文献互作（POST legacy CGI，reference+MI+pcc，正文标“有文献+MI/无文献”）；水稻走 `/api/interactions`（只有 total_hits/Num_species/Quality/pcc，**没有证据类型/文献字段，不称实验验证或预测**）；不返回 PDI |
| `bar_localization` | 按基因取亚细胞定位：拟南芥走 SUBA4（POST legacy CGI，`includes_experimental`/`includes_predicted` flags + 位置分数）；水稻走 `/api/loc`（只有 `predicted_location`，无证据分类、不是 SUBA）；定位不等于表达，空记录不写成“不存在” |
| `orthodb_search` | 在 OrthoDB v13 按关键词、基因 ID 或物种搜直系同源组（OG）：返回 OG ID、名称、层级、基因数、`present_in` 物种数，并报上游 `count` 与本页条数；Viridiplantae 必须 `level=33090`（不传会混入 Eukaryota 等更高层级）；`skip` 越过末尾单独说明，不当 0 条命中；**OG 不等于 Pfam/InterPro 结构域家族或 MADS-box 等基因家族**；只查询级，不提供整包下载 |
| `orthodb_og` | 取单个 OG 的 group 注释（名称/层级/`present_in`/层级总物种/单拷贝/多拷贝/InterPro）与 `/tab` 成员表；正文只给物种分布和少量成员样例，**完整 7 列 TSV 落本地缓存并写 manifest**（URL/状态/字节/sha256/取数时刻/许可）；`pub_gene_id` 是物种内公共编号/符号（不保证唯一，可能是 `LRIT1` 这类符号），不能跨物种当模型 ID；200+null 不判“OG 不存在”，也不提供 bulk |
| `orthodb_species` | 列 OrthoDB v13 某个 clade（默认 33090 Viridiplantae）的物种目录：学名、`taxon_id`（`taxid_version`，如 `3702_0`）、组装；报 `/current`、v13、v12 的 release_id（当前 v13.0 / 旧版 v12.2），**上游没有发布日期，不推断**；目录 413 个 Viridiplantae 物种不等于本仓已逐物种验证；不返回基因、序列或整包下载 |
| `planteome_terms` | 在 Planteome 本体术语里按关键词检索（名称/定义/同义名），可限定 `ontology`（PO/TO/GO/PATO/PECO…），返回 term ID、名称、所属本体、定义摘要、是否 obsolete；obsolete 原样标出、不静默丢弃；0 条不等于术语不存在 |
| `planteome_term` | 按 accession 取单个术语：定义与来源、同义名、obsolete/replaced_by、**直接父/子**（来自 topology 边，不是 is_a/part_of 闭包）、外部数据库 xref（AmiGO Mappings，不是 term↔term 等价映射）；未知 ID 写“本次未取到”，不写“不存在” |
| `planteome_annotations` | 查 gene/QTL ↔ 本体术语的注释关联：按 `term_id` 给总数与按物种计数，或按 `bioentity` 文本检索，可加 `taxon` 过滤；返回实体/类型/物种/术语/注释来源/证据；**注释条数不是表达量或表型测量值** |
| `phytozome_search_genomes` | 在 Phytozome（JGI）文件目录按关键词检索 genome：返回 JGI `genome_id`、名称、注释版本、文件数、`data_utilization_status`；`q` 是目录文本检索（不是精确物种名），同物种多个组装会各占一行；0 条不等于物种不存在 |
| `phytozome_genome` | 取单个 genome 摘要：注释/组装版本、文件总数/总大小、按类型计数、GFF3 数与非 RESTORED 数；`genome_id` 是 JGI `phytozome_genome_id`（如 323），不是 NCBI taxid |
| `phytozome_files` | 列 genome 的文件目录：按 `file_type`（gff/fasta/text…）与 `name_contains` 过滤，返回文件名/大小/状态/`md5sum`/`data_utilization_status` 与 `files-download.jgi.doe.gov` 下载路径；只回清单与链接，不下载、不解析 GFF3；非 RESTORED 需上游恢复 |
| `panther_classify` | 按基因 ID + taxon ID 查 PANTHER 家族/亚家族：family_id、sf_id、名称、映射记录与 GO 术语数。一次最多 10 个基因；`unmapped_list` 是未映射，不等于基因不存在；family 是进化分类，不是实验验证；geneinfo 不返回证据码 |
| `panther_family` | 按 PTHR 家族查成员叶节点：基因符号、物种、基因 ID、定义、亚家族；`organism` 作为 `taxonFltr` 收窄上游，全物种大树可能 45 s 超时并报错（不是没有成员）；treeinfo 不带家族名，家族名用 `panther_classify` 查 |
| `panther_go` | 按家族取 GO 注释（本地 PAINT 缓存）：GO ID、节点计数、亚家族分布、蛋白分类；`subfamily` 可只看一个 SF。证据码统一标 IBA 并写明文件不逐行给证据码；缓存未就位明确报错并给下载/建索引命令，不返回空结果；数据只在本机缓存、不再分发 |
| `pdbe_search_structures` | 在 PDBe 检索**实验解析**的 PDB 条目：按关键词 / 物种拉丁名 / UniProt accession，可加实验方法与最高分辨率（Å）过滤；返回 PDB ID、方法、分辨率、物种、标题，并同时报「实体文档数（按链）」与「去重条目数（`group.ngroups`）」。0 条不等于 PDB 没有该蛋白/物种（可能被过滤掉）；分辨率「未给」是上游没有值（NMR/部分 cryo-EM），不是 0；**预测结构请用 AlphaFold 源**；只查询级、不下载坐标 |
| `pdbe_entry_details` | 按 4 字符 PDB ID 取单条目：标题、实验方法与测定方法、分辨率 / 低分辨率限、R-work / R-free、空间群、沉积/发布/修订日期、作者、实体组分（蛋白/DNA/RNA/配体/水…）、生物学组装与 PDBe 条目页链接。**实验结构 ≠ 预测模型**；R-free 低只说明模型与数据吻合、不等于结构一定正确；NMR 等无分辨率/R-free 时原样标「未给」；只读元数据、不下载 PDB/mmCIF |
| `pdbe_uniprot_structures` | 按 canonical UniProt accession 列 PDBe 的 `best_structures` 实验结构映射：PDB ID、链、方法、分辨率、该链覆盖 UniProt 序列的比例（coverage）与 UniProt/结构残基区间、tax_id；coverage 是序列覆盖比例、**不是结构质量或置信度**，低 coverage 只说明只解析了片段。合法 accession 但 PDB 无条目时上游 404 + 明确 no-data 消息，工具如实报「本次没有数据」；与 AlphaFold（预测模型 + pLDDT）互补 |
| `gprofiler_enrich` | 对一组植物基因做 g:GOSt 富集：organism + query（1–100 个 ID）+ 可选 `sources`/`threshold`/`correction`/`all_results`/`no_iea`/`domain_scope`/`background`/`include_evidence`；正文给 source、term、p 值、term 大小、交集、查询数与背景。默认 GO:BP / gSCS / 0.05；**富集是统计结果不是因果**，0 条显著不等于没有功能或没有富集；默认不把空 `sources` 解释成“全部源” |
| `gprofiler_convert` | g:Convert 基因 ID 转换：organism + `target` 命名空间（ENSG / UNIPROTSWISSPROT / ENTREZGENE / TAIR_LOCUS 等）+ query；一个输入可多行（`n_converted>1`）；`converted=None` 只表示本次未转换（target 可能不是该物种可用的命名空间），不等于 ID 不存在；不返回序列/表达/功能注释 |
| `gprofiler_orth` | g:Orth 跨物种直系同源映射：organism + target 物种 + query；一个输入可多行（`n_result>1`）；`ortholog_ensg=N/A` 只表示上游本次未给出映射，不等于没有同源基因；同源映射不等于功能等价或共线关系 |
| `plantcyc_databases` | 列 PlantCyc/PMN 当前 release 的 database 目录（id、文件日期、大小、匹配数）；只读桶列表，不下载通路文件；581 个文件是 database 数，不是物种数；不提供整库注册包下载 |
| `plantcyc_pathways` | 在某个 database 里按 pathway 名/ID 关键词检索：返回 pathway ID、名称、去重反应/EC/蛋白/基因数；首次查询下载该 database 的 8 列 tab 文件并缓存（manifest 写 URL/HTTP/字节/sha256/许可/release）；0 条只表示本次文件无匹配 |
| `plantcyc_pathway` | 取单个通路（Pathway Tools frame ID，如 `PWY-6554`）：名称、行数与去重计数、reaction/EC/protein/gene 明细；正文有上限，完整行在 structuredContent；不在本文件里的 ID 标 `NO_DATA_CONFIRMED` 并说明“不等于别处不存在” |
| `aragwas_search` | 在 AraGWAS（拟南芥单物种）按关键词搜 GWAS study / 表型 / AGI 基因；返回三组结果与上游计数，不返回关联记录本身 |
| `aragwas_study_associations` | 取单个 study 的表型、样本量、阈值与 DOI + top associations；可按 permutation/Bonferroni/不过滤、chr、MAF、注释类型过滤；`score` 是 -log10(p)，不是因果 |
| `aragwas_gene_associations` | 取单个 AGI 基因的注释摘要（isoform/坐标/描述）+ 基因区关联；只接受基因模型 ID，不接受 `.1` isoform；不返回序列/表达 |
| `ncbiblast_submit` | 提交一次 NCBI BLAST 比对（blastn/blastp/blastx/tblastn/tblastx；单条 FASTA/accession/纯序列 ≤1000 残基），返回 RID 与 RTOE；**默认 taxid=33090（Viridiplantae）只搜植物**，`taxid=0` 才全库；一次只发一个请求、不自动轮询/重试 |
| `ncbiblast_status` | 查一个 BLAST RID 的状态（READY/WAITING/UNKNOWN）与 `ThereAreHits`/RTOE；**一次调用只查一次**，NCBI 要求同一 RID ≥60 秒；`UNKNOWN` 是结果不可取（过期/写错），不是「没有命中」 |
| `ncbiblast_results` | READY 后取比对结果：命中 accession、描述、bitscore、E 值、一致性%，以及 BLAST 程序版本与数据库规模；**相似性命中 ≠ 直系/旁系同源判定**；0 条只写「本次 0 条显著命中」，不下载受试序列/整库 |
| `thalemine_gene` | 按拟南芥 AGI（`AT3G24650`）或精确 symbol（`ABI3`）取 TAIR 基因注释：名称、物种、染色体、长度、TAIR 短描述/别名/curator summary；**symbol 是精确匹配**，不支持模糊/别名检索；不返回表达量，0 条只说明本次没匹配 |
| `thalemine_interactions` | 按 AGI/symbol 取 BioGRID/IntAct **策展互作**：伙伴 AGI/symbol、数据集、检测方法、互作类型/关系、PubMed；同时查 participant1 与 participant2 两个方向，一行一条证据，同一伙伴可有多条；**不是 STRING 置信网络**，不返回 PDI；单次最多取 200 行，`limit` 控制展示的伙伴数 |
| `thalemine_generif` | 按 AGI/symbol 取 NCBI **GeneRIF** 功能语句：annotation、最后更新时间、PubMed 与标题，按更新时间倒序；**功能注释不是表达量/表型测量**，历史语句可能被后续工作修正；0 条不等于没有 GeneRIF |
| `maizegdb_gene` | 按 MaizeGDB gene model ID 取 B73 NAM v5 基因结构/位置：染色体、起止、链、biotype、转录本/外显子/CDS、canonical、locus、symbol、GO；v4 ID 经 locus 映射到 v5，一对多时列候选、不自动挑；**不返回序列、变异、表型或表达量** |
| `maizegdb_expression` | 按 gene model ID 取 Walley et al. 2016 发育图谱的 FPKM（B73 v4，23 个组织/条件）：v5 经 locus 映射到 v4，一对多时列候选、不自动合并/平均；`tissue` 可子串过滤；**FPKM 不是 raw counts/TPM，只代表 B73 v4，不是跨物种结论** |
| `maizegdb_locus` | 按 locus 名（数字/symbol）或 gene model ID 查 MaizeGDB locus：坐标范围、包含的 v5 gene model、symbol、GO 并集、可接 Walley 2016 的 v4 表达基因；同 locus 可有多个 gene model；不返回表达值 |
| `onekg_variants` | 按染色体区间（`chrom`+`start`+`end`）或 TAIR10 基因 ID（`gene`）查 1001G v3.1 imputed SNP：位置、value=1 的 accession 计数与频率（分母 1,135）。矩阵是 0/1 二值，不含 REF/ALT、indel/SV；不返回逐 accession 基因型、不做 GWAS；正文按 4 KB 预算最多 30 行，完整行在 raw |
| `onekg_accessions` | 按生态型名子串 / admixture group（精确）/ collector / 测序方筛选 1,135 个 accession，返回 ID、名称、CS 编号、经纬度、admixture group、Seq By。表里没有国家字段，admixture group 不是国家；只给元数据，不含基因型/表型 |
| `onekg_accession` | 按 accession ID（与 VCF 样本列/矩阵一致）或生态型名称取单条元数据；未收录只说明不在 1,135 表里，不等于该生态型不存在 |

分类分三轴：物种覆盖、数据类型、查询意图；官方MCP/公开API是接入方式，本仓工具是封装层，不重复计源。Strawberry首版仅GET，不包含批量序列、导出、单细胞、表观或GWAS实际查询。HTML404仅说明未获业务响应，不能断定基因不存在。

每个工具的输出末尾都带出处：`源 / 完整请求（含参数）/ HTTP 状态 / 耗时 / 查询时刻`，
数据版本口径另起一行，未知就写未知。单次输出上限 **4 KB（UTF-8 字节）**，超出会截断正文但**保留完整出处**。


---

## License

MIT © 2026 maorong-rong
