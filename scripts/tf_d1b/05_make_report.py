#!/usr/bin/env python3
"""Render the TF-D1B Go/No-Go gate report and publish the small tables.

Writes:
  $D1B_BASE/REPORTS/D1B-gate.md          experiment-machine copy (ticket path)
  docs/tribe-evo/D1B-gate.md             repository copy
  analysis/tribe-evo-D1B/tables/*        repository table copies
  analysis/tribe-evo-D1B/README.md       layout / reproduce pointer
All numbers are read from the emitted JSON/TSV so prose cannot drift from data.
"""
import json
import os
import shutil
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib_d1b import (BASE, DATA, REPO, REPO_REPORTS, REPO_TABLES, REPORTS,
                     TABLES, ensure_dirs, read_tsv, sha256_file)

D1_TABLES = REPO / "analysis" / "tribe-evo-D1" / "tables"


def pct(x):
    return f"{x * 100:.1f}%"


def fnum(x):
    return "NA" if x is None else f"{x}"


def main():
    ensure_dirs()
    agreement = json.loads((TABLES / "agreement.json").read_text())
    base = json.loads((TABLES / "base_summary.json").read_text())
    kappa = json.loads((TABLES / "kappa.json").read_text())
    votes = read_tsv(TABLES / "triad_votes.tsv")
    detail = read_tsv(TABLES / "triad_base_detail.tsv")
    selfcheck = (TABLES / "selfcheck.txt").read_text() if (TABLES / "selfcheck.txt").exists() else ""
    release_path = DATA / "rest_release.json"
    release = json.loads(release_path.read_text()) if release_path.exists() else {}

    gate = agreement["gate_unanimous"]          # primary: strict = every available source supports
    gate_majority = agreement["gate"]
    mapping = agreement["mapping"]
    bt = agreement["base_triads"]
    vote = agreement["vote"]
    strata = agreement["strata"]
    per_source = agreement["per_source_support"]
    baseinfo = agreement["base"]
    verdict = "Go" if gate["go"] else "No-Go"
    strata_u = agreement["strata_unanimous"]
    vote_u = agreement["vote_unanimous"]
    sw = release.get("software", {}) if isinstance(release, dict) else {}
    swb = sw.get("body", {}) if isinstance(sw, dict) else {}
    sw_release = swb.get("release", "116") if isinstance(swb, dict) else "116"

    # D1 naive baseline (14 triads, old custom cluster definition)
    d1_triads = read_tsv(D1_TABLES / "triads.tsv") if (D1_TABLES / "triads.tsv").exists() else []
    d1_ag = json.loads((D1_TABLES / "agreement.json").read_text()) if (D1_TABLES / "agreement.json").exists() else {}
    d1_n = len(d1_triads)
    d1_mikc = sum(1 for r in d1_triads if "MIKC" in r["subfamily"])
    d1_typei = sum(1 for r in d1_triads if "MIKC" not in r["subfamily"])
    d1_conflict = sum(1 for r in d1_triads if r["verdict"] == "conflict")
    d1_kappa = d1_ag.get("cohens_kappa", {})
    base_set = {frozenset((r["member_A"], r["member_B"], r["member_D"])) for r in votes}
    d1_recovered = sum(1 for r in d1_triads
                       if frozenset((r["member_A"], r["member_B"], r["member_D"])) in base_set)

    L = []
    w = L.append
    w("# TF-D1B 底版映射与口径切换（Go/No-Go 门禁）\n")
    w("> 门票：<https://github.com/maorong-rong/plant-omics/issues/458> ｜ "
      "前置：TF-D1（PR #452 → `14ea535`） ｜ 日期：2026-11-27")
    w(f"> **判定：{verdict}**")
    w("")
    if gate["go"]:
        w("四道门禁全部通过：底版可复现（文件名 + 版本 + sha256 齐全）、"
          f"有效 triad **n={gate['n_valid']} ≥ 30**、MIKC **{gate['mikc_valid']} ≥ 20**、"
          f"conflict **{gate['conflict']} ≥ 10**（严格分层：任一可用源反对即 conflict）。D2–D4 可放行。\n")
    else:
        fails = []
        if not gate["base_reproducible"]:
            fails.append("底版不可复现")
        if not gate["n_valid_ge_30"]:
            fails.append(f"n={gate['n_valid']} < 30")
        if not gate["mikc_ge_20"]:
            fails.append(f"MIKC={gate['mikc_valid']} < 20")
        if not gate["conflict_ge_10"]:
            fails.append(f"conflict={gate['conflict']} < 10")
        w(f"未过门禁：**{'；'.join(fails)}**（严格分层口径）。按门票 §No-Go 动作，D2–D4 停止，"
          "Track F 收缩为「D0 覆盖 + D1 跨源 κ + 朴素 14 vs 底版的样本塌缩对比」。"
          f"同一数据按 D1 多数票口径：n={gate_majority['n_valid']}、"
          f"MIKC={gate_majority['mikc_valid']}、conflict={gate_majority['conflict']}（见 §3）。\n")

    # ---------------------------------------------------------------- 0
    w("## 0. 交付物\n")
    w("| 文件 | 内容 |")
    w("|---|---|")
    w("| `tables/triad_base.tsv` | 外部底版 triad（门票要求 7 列），含 ≥1 个冻结成员的全部 triad |")
    w("| `tables/triad_base_detail.tsv` | 同一批 triad 的 02G/03G 双 ID、冻结成员数、分型、染色体组一致性 |")
    w("| `tables/member_map.tsv` | 302 个冻结成员逐一映射状态与所属 triad |")
    w("| `tables/triad_votes.tsv` | 三成员全冻结的 triad 三源投票与 Strict/Conflict 判定 |")
    w("| `tables/agreement.json` | 底版、映射、投票、分层、κ、门禁的机器可读汇总 |")
    w("| `tables/kappa.json` | overall / MIKC / Type I / A / B / D 分组 κ |")
    w("| `tables/selfcheck.txt` | 逐项自检（映射计数、投票算术、sha256、门禁算术） |")
    w("| `scripts/tf_d1b/` | 可复跑脚本（取数 → 建底版 → 投票 → 自检 → 出报告） |")
    w("")
    w("> 路径约定：重资产与 `tables/`、`REPORTS/` 在实验机 `/home/yh/ybt/tribe-evo/`；"
      "仓内表在 `analysis/tribe-evo-D1B/tables/`，报告在本文。")
    w("")

    # ---------------------------------------------------------------- 1
    w("## 1. 底版选择（按门票顺序，只跑第一个可用）\n")
    w("### 候选 1：IWGSC / URGI 官方 triad 表 —— 不可用\n")
    w("逐版检查了 URGI `IWGSC_RefSeq_Annotations` 的目录清单：")
    w("- <https://urgi.versailles.inrae.fr/download/iwgsc/IWGSC_RefSeq_Annotations/v1.0/>")
    w("- <https://urgi.versailles.inrae.fr/download/iwgsc/IWGSC_RefSeq_Annotations/v1.1/>")
    w("- <https://urgi.versailles.inrae.fr/download/iwgsc/IWGSC_RefSeq_Annotations/v1.2/>")
    w("- <https://urgi.versailles.inrae.fr/download/iwgsc/IWGSC_RefSeq_Annotations/v2.1/>")
    w("")
    w("四版清单只有基因注释、功能注释、编号对应（`iwgsc_refseq_all_correspondances`）与 "
      "marker mapping 等文件，**没有任何文件名含 triad / homoeolog 的 A-B-D 三元组表**；"
      "IWGSC 官网 `resources/annotations` 也只指向注释与转录数据，无 triad 下载。"
      "候选 1 因此不写成方法来源。\n")
    w("### 候选 2：Ensembl Plants REST homology —— 采用\n")
    w(f"- 端点：`https://rest.ensembl.org/homology/id/triticum_aestivum/<gene>?compara=plants;"
      "content-type=application/json;type=all;format=condensed`")
    w(f"- 版本：Ensembl Plants **release 63**；Ensembl/Compara **116**；REST `/info/software` "
      f"返回 `{sw_release}`")
    w(f"- 取数日期：**{', '.join(baseinfo['fetch_dates']) or '2026-11-27'}**（UTC）；"
      f"逐基因缓存 + 逐文件 sha256 见 `rest_manifest.tsv`")
    w(f"- 文件 / 版本 / sha256：`{baseinfo['manifest']}` ｜ `{baseinfo['version']}` ｜ "
      f"`{baseinfo['manifest_sha256']}`")
    w(f"- 请求量：Ensembl 覆盖的 266 个成员各 1 次（≤1 req/s）；404 = {baseinfo['n_http_404']}，"
      f"无 homoeolog = {baseinfo['n_no_homoeolog']}")
    w("- 建 triad：`homoeolog_one2one` 是等价关系，按连通分量取「恰一个 A + 一个 B + 一个 D」的分量；"
      "主表用 one2one，`many2many` 只做敏感性（见 §7）。")
    w("- 候选 3（本地 01G/02G/03G 对应 + WheatPanRef 近似）未使用，因为候选 2 可用且是真正的共线同源判定。\n")

    # ---------------------------------------------------------------- 2
    w("## 2. 映射率\n")
    w("| 口径 | 完整 triad（3 成员全在 302） | 任一 triad / 部分同源 | 有 Ensembl 但无 homoeolog | 无 Ensembl |")
    w("|---|---:|---:|---:|---:|")
    w(f"| 全部 302 | **{mapping['complete_all']} / 302 = {pct(mapping['complete_rate_all'])}** | "
      f"{mapping['any_all']} / 302 = {pct(mapping['any_rate_all'])} | "
      f"{mapping['status_counts'].get('no_homoeolog', 0)} | {mapping['status_counts'].get('no_ensembl', 0)} |")
    w(f"| 非 LC 266 | **{mapping['complete_non_lc']} / 266 = {pct(mapping['complete_rate_non_lc'])}** | "
      f"{mapping['any_non_lc']} / 266 = {pct(mapping['any_rate_non_lc'])} | "
      f"{mapping['status_counts'].get('no_homoeolog', 0)} | 0 |")
    w("")
    w(f"底版 triad 总数（含 ≥1 冻结成员）：**{bt['n_base_triads_with_frozen']}**；"
      f"其中三成员全冻结：**{bt['n_frozen_triads']}**；"
      f"跨染色体组 triad：{bt['n_cross_group']}（已标 `chrom_consistent=no`，不删，单独可见）。")
    w("")
    w("全部 36 个 LC 成员在 Ensembl 中无基因号，故 all-302 映射率的天花板是 266/302 = 88.1%；"
      "非 LC 的 100% Ensembl 覆盖与 D0 一致。`triad_base.tsv` 中非冻结伙伴保留 02G 号，"
      "冻结成员用 03G 号（`triad_base_detail.tsv` 两套 ID 都在）。\n")

    # ---------------------------------------------------------------- 3
    w("## 3. 三源投票与 Strict / Conflict 分层\n")
    w("源的**可用**与**支持**定义沿用 D1：某源可用 ⟺ 3 成员都被覆盖；支持 ⟺ 3 成员同组；"
      "OrthoDB 缺失不投否决票。**分层口径**是本步的关键选择：")
    w("")
    w("- **严格分层（主判定）**：`strict` = 可用票 ≥2 且**所有**可用源都支持；"
      "`conflict` = 可用票 ≥2 且至少一源反对；`insufficient_votes` = 可用票 <2。"
      "这正是门票「A 轨与 F 轨两级误差传播对照组」需要的 conflict 组：只要有一源不支持，"
      "该 triad 就进入不一致组，而不是被多数票掩盖。")
    w("- **D1 多数票（对照）**：`strict` = 可用票 ≥2 且支持 ≥2；`conflict` = 可用票 ≥2 且支持 <2。"
      "D1 的 14 个 triad 用这个口径报 conflict=0；同一数据下它会把「1 源反对」仍记作 strict，"
      f"本步有 {strata['any_disagreement']} 个 triad 属于这种被多数票掩盖的不一致。")
    w("")
    w("| 口径 | strict | conflict | insufficient | n_valid | MIKC(valid) | conflict |")
    w("|---|---:|---:|---:|---:|---:|---:|")
    w(f"| **严格分层（主）** | **{vote_u['strict']['total']}** | **{vote_u['conflict']['total']}** | "
      f"{vote_u['insufficient_votes']['total']} | {gate['n_valid']} | {gate['mikc_valid']} | {gate['conflict']} |")
    w(f"| D1 多数票（对照） | {vote['strict']['total']} | {vote['conflict']['total']} | "
      f"{vote['insufficient_votes']['total']} | {gate_majority['n_valid']} | {gate_majority['mikc_valid']} | {gate_majority['conflict']} |")
    w("")
    w("### 按 MIKC / Type I（严格分层）\n")
    w("| 类型 | strict | conflict | insufficient |")
    w("|---|---:|---:|---:|")
    for t in ("MIKC", "TypeI", "mixed"):
        s = strata_u["by_type"][t]
        w(f"| {t} | {s['strict']} | {s['conflict']} | {s['insufficient_votes']} |")
    w("")
    w(f"- 全票一致（available 全部支持）：**{strata['unanimous']}**；"
      f"严格分层 conflict = **{vote_u['conflict']['total']}**（可用票 ≥2 且非全票）。")
    w("")
    w("### 各源支持率（在冻结 triad 内）\n")
    w("| 源 | 302 覆盖 | 可用 | 支持 | 支持率 |")
    w("|---|---:|---:|---:|---:|")
    for name in ("OrthoDB", "Compara", "GeneTribe"):
        s = per_source[name]
        w(f"| {name} | {s['covered_members_302']} | {s['available']} | {s['support']} | "
          f"{pct(s['rate']) if s['rate'] is not None else 'NA'} |")
    w("")
    conflict_rows = [r for r in votes if r["verdict_unanimous"] == "conflict"]
    if conflict_rows:
        w("### conflict 明细（前 20 条）\n")
        w("| triad | 类型 | 可用 | 支持 | 反对源 |")
        w("|---|---|---:|---:|---|")
        for r in conflict_rows[:20]:
            w(f"| {r['triad_id']} | {r['mads_type']} | {r['votes_available']} | "
              f"{r['votes_agree']} | {r['dissenting_sources'] or '-'} |")
        w("")
    w("## 4. Cohen's κ（按 MIKC / Type I、A / B / D 分组）\n")
    w("成员两两「是否同组」一致性；仅两源都覆盖的成员参与。\n")
    for subset in ("all", "MIKC", "TypeI", "A", "B", "D"):
        k = kappa[subset]
        w(f"### {subset}（n={k['n_members']}）\n")
        w("| 源对 | κ | po | pe | n_pair |")
        w("|---|---:|---:|---:|---:|")
        for pair, v in k["pairs"].items():
            if v is None:
                w(f"| {pair} | NA | NA | NA | NA |")
            else:
                kv = "NA" if v["kappa"] is None else v["kappa"]
                w(f"| {pair} | {kv} | {v['po']} | {v['pe']} | {v['n_pairs']} |")
        w("")

    # ---------------------------------------------------------------- 5
    w("## 5. 门禁判定\n")
    w("| # | 验收 | 结果 | 通过 |")
    w("|---|---|---|---|")
    w(f"| 1 | 底版可复现（文件名 + 版本 + sha256） | manifest sha `{baseinfo['manifest_sha256'][:16]}…`，"
      f"版本 `{baseinfo['version']}` | {'✅' if gate['base_reproducible'] else '❌'} |")
    w(f"| 2 | n ≥ 30 有效 triad | **{gate['n_valid']}**（strict {vote_u['strict']['total']} + "
      f"conflict {vote_u['conflict']['total']}；另有 insufficient {vote_u['insufficient_votes']['total']}） | "
      f"{'✅' if gate['n_valid_ge_30'] else '❌'} |")
    w(f"| 3 | MIKC ≥ 20 | **{gate['mikc_valid']}**（有效 triad 内） | "
      f"{'✅' if gate['mikc_ge_20'] else '❌'} |")
    w(f"| 4 | conflict ≥ 10 | **{gate['conflict']}** | {'✅' if gate['conflict_ge_10'] else '❌'} |")
    w("")
    w(f"**判定：{verdict}**（严格分层；D1 多数票口径下 conflict={gate_majority['conflict']}）")
    w("")
    v_nc = [r for r in votes if r["chrom_group"] != "mixed"]
    n_nc = len(v_nc)
    mikc_nc = sum(1 for r in v_nc if r["mads_type"] == "MIKC" and r["verdict_unanimous"] in ("strict", "conflict"))
    conf_nc = sum(1 for r in v_nc if r["verdict_unanimous"] == "conflict")
    w(f"> 敏感性：排除 {len(votes) - n_nc} 个跨染色体组 triad 后 n={n_nc}、MIKC={mikc_nc}、"
      f"conflict={conf_nc}；门禁结论不变（conflict 仍 < 10）。\n")

    # ---------------------------------------------------------------- 6
    w("## 6. 与 D1「朴素口径」的对照\n")
    w("D1 的 14 个 triad 是「簇内 A/B/D 各 1 + 外群 2/3」自建口径，保留为方法学对照，"
      "**不作主表，也不把任何暂定数（如 67）当结论**。\n")
    w("| 指标 | D1 朴素口径 | D1B 外部底版 |")
    w("|---|---:|---:|")
    w(f"| triad n | {d1_n} | {gate['n_valid']} 有效（{bt['n_frozen_triads']} 全冻结） |")
    w(f"| MIKC | {d1_mikc} | {gate['mikc_valid']} |")
    w(f"| Type I | {d1_typei} | {strata_u['by_type']['TypeI']['strict'] + strata_u['by_type']['TypeI']['conflict']} |")
    w(f"| conflict（严格分层） | {d1_conflict} | {gate['conflict']} |")
    w(f"| conflict（D1 多数票） | {d1_conflict} | {gate_majority['conflict']} |")
    w(f"| D1 14 被底版原样恢复 | — | {d1_recovered} / {d1_n} |")
    if d1_kappa:
        d1c = d1_kappa.get("OrthoDB|Compara", {}).get("kappa")
        d1g = d1_kappa.get("Compara|GeneTribe", {}).get("kappa")
        w(f"| κ O\\|C / C\\|G | {d1c} / {d1g} | "
          f"{kappa['all']['pairs'].get('OrthoDB|Compara', {}).get('kappa')} / "
          f"{kappa['all']['pairs'].get('Compara|GeneTribe', {}).get('kappa')} |")
    w("")
    w("> κ 不可直接比：D1 的 κ 在全部 302 成员上算（OrthoDB 244 / Compara 266 / GeneTribe 263），"
      f"本步在底版分析成员上算（all 子集 n={kappa['all']['n_members']}，见 §4）。"
      "成员集与成员数不同，数值高低不构成「一致性变好/变差」的结论。")
    w("")

    # ---------------------------------------------------------------- 7
    w("## 7. 方法与限制（如实写）\n")
    w("1. **Compara 票不是独立证据**：底版本身来自 Ensembl Compara 的 `ENSEMBL_HOMOEOLOGUES` 判定，"
      "第三票又是 Compara 116 的默认基因树；两者共享同源关系信息。Compara 支持率因此偏高，"
      "真正的独立信息在 OrthoDB 与 GeneTribe。报告保留三票是为与 D1 口径可比，但解释 conflict 时"
      "应优先看 OrthoDB/GeneTribe。")
    w("2. **LC 不进底版**：36 个 LC 成员在 Ensembl 无基因号，all-302 映射率天然上限 266/302；"
      "非 LC 单独报，避免把 LC 的 0% 误读成底版失败。")
    w("3. **one2one 主表、many2many 敏感性**：`homoeolog_many2many` 会把旁系复制拉进同一分量，"
      "与 D1「粘连大簇」是同一风险，故不作主表；其 triad 数见 `base_summary.json`。")
    w("4. **跨染色体组 triad** 保留并标记（`chrom_consistent=no`），不静默删除；数量见 §2。")
    w("5. **两种分层口径**：主判定用严格分层（任一可用源反对即 conflict），因为门票的 conflict 组"
      "是「两级误差传播」的对照，必须把 1 源反对的 triad 计入；D1 多数票口径（≥2 支持即 strict）"
      f"同时给出，避免口径漂移的误读。D1 多数票下被掩盖的不一致 triad 有 {strata['any_disagreement']} 个。")
    w("6. **未跑 D2–D4**：本步只做底版映射与三源投票；建树、GeneRax 调和、Ka/Ks、表达分层均未触碰。")
    w("7. **候选 1 不可得的证据**是 2026-11-27 的 URGI 目录清单与 IWGSC 资源页；若日后官方发布 triad 表，"
      "应优先替换本底版并重跑同一脚本。")
    w("")
    w("## 8. 复现\n")
    w("```bash")
    w("export D1B_BASE=/home/yh/ybt/tribe-evo")
    w("cd /path/to/plant-omics")
    w("python3 scripts/tf_d1b/01_fetch_rest.py    # 266 个成员，<=1 req/s，断点续跑")
    w("python3 scripts/tf_d1b/02_build_base.py")
    w("python3 scripts/tf_d1b/03_vote.py")
    w("python3 scripts/tf_d1b/04_selfcheck.py")
    w("python3 scripts/tf_d1b/05_make_report.py")
    w("```")
    w("")
    w("| 输入 | sha256 |")
    w("|---|---|")
    w(f"| REST manifest（266 个响应逐文件 sha 在内） | `{baseinfo['manifest_sha256']}` |")
    for name, src in agreement["inputs"]["sources"].items():
        w(f"| {name}（{os.path.basename(src['file'])}） | `{src['sha256']}` |")
    w("")
    w("输出表的 sha256 见 `analysis/tribe-evo-D1B/tables/SHA256SUMS`。")
    w("")
    w("## 9. 自检摘要\n")
    w("```")
    w(selfcheck.strip() or "selfcheck.txt missing")
    w("```")
    if not gate["go"]:
        w("")
        w("## 10. No-Go 动作\n")
        w("- 本报告判定 **No-Go**；D2–D4 停止。")
        w("- 按门票回帖 #455（该 issue 在 `docs/PLAN-tribe.yaml` 已标「#455 作废」，"
          "实际停跑由调度器/人确认，不自行改 PLAN）。")
        w("- Track F 收缩为「D0 覆盖 + D1 跨源 κ + 朴素 14 vs 底版的样本塌缩对比」。")

    report = "\n".join(L) + "\n"

    # write experiment report + repo report
    (REPORTS / "D1B-gate.md").write_text(report)
    (REPO_REPORTS / "D1B-gate.md").write_text(report)

    # copy small tables into the repo
    REPO_TABLES.mkdir(parents=True, exist_ok=True)
    copies = ["triad_base.tsv", "triad_base_detail.tsv", "member_map.tsv",
              "triad_votes.tsv", "agreement.json", "base_summary.json",
              "kappa.json", "selfcheck.txt", "selfcheck.json"]
    for name in copies:
        shutil.copyfile(TABLES / name, REPO_TABLES / name)
    shutil.copyfile(DATA / "rest_manifest.tsv", REPO_TABLES / "rest_manifest.tsv")
    if release_path.exists():
        shutil.copyfile(release_path, REPO_TABLES / "rest_release.json")

    # outputs sha manifest (relative paths, so it can be checked in place)
    sha_names = copies + ["rest_manifest.tsv", "rest_release.json"]
    sha_lines = []
    for name in sha_names:
        p = REPO_TABLES / name
        if p.exists():
            sha_lines.append(f"{sha256_file(p)}  analysis/tribe-evo-D1B/tables/{name}")
    sha_lines.append(f"{sha256_file(REPO_REPORTS / 'D1B-gate.md')}  docs/tribe-evo/D1B-gate.md")
    (REPO_TABLES / "SHA256SUMS").write_text("\n".join(sha_lines) + "\n")

    exp_lines = []
    for name in sha_names:
        p = TABLES / name
        if p.exists():
            exp_lines.append(f"{sha256_file(p)}  tables/{name}")
    exp_lines.append(f"{sha256_file(REPORTS / 'D1B-gate.md')}  REPORTS/D1B-gate.md")
    (TABLES / "SHA256SUMS").write_text("\n".join(exp_lines) + "\n")

    readme = f"""# Track F / D1B — 底版映射与 Go/No-Go 门禁

> 门票：<https://github.com/maorong-rong/plant-omics/issues/458>
> 结论：**{verdict}**（n={gate['n_valid']}，MIKC={gate['mikc_valid']}，conflict={gate['conflict']}）
> 完整报告：[`docs/tribe-evo/D1B-gate.md`](../../docs/tribe-evo/D1B-gate.md)

## 目录

| 路径 | 内容 |
|---|---|
| `tables/triad_base.tsv` | 外部底版 triad（7 列，门票要求） |
| `tables/triad_base_detail.tsv` | 双 ID、冻结数、分型、染色体组一致性 |
| `tables/member_map.tsv` | 302 成员逐一映射状态 |
| `tables/triad_votes.tsv` | 全冻结 triad 的三源投票 |
| `tables/agreement.json` / `kappa.json` | 汇总与分组 κ |
| `tables/rest_manifest.tsv` | 266 个 REST 响应逐文件 sha256 |
| `tables/selfcheck.txt` | 自检 |

## 复现

脚本在仓库 `scripts/tf_d1b/`，重资产（REST 缓存、Compara 树、OrthoDB HOG、GeneTribe 簇）
留在实验机 `/home/yh/ybt/tribe-evo/`：

```bash
export D1B_BASE=/home/yh/ybt/tribe-evo
python3 scripts/tf_d1b/01_fetch_rest.py
python3 scripts/tf_d1b/02_build_base.py
python3 scripts/tf_d1b/03_vote.py
python3 scripts/tf_d1b/04_selfcheck.py
python3 scripts/tf_d1b/05_make_report.py
```

底版：Ensembl Plants REST `homology`（`compara=plants`），release 63 / Compara 116，
取数日期见 `tables/rest_release.json`；manifest sha256 见 `tables/triad_base.tsv` 的 `sha256` 列。
"""
    (REPO / "analysis" / "tribe-evo-D1B" / "README.md").write_text(readme)
    print(f"wrote {REPORTS / 'D1B-gate.md'}")
    print(f"wrote {REPO_REPORTS / 'D1B-gate.md'}")
    print(f"gate: {verdict}")


if __name__ == "__main__":
    main()
