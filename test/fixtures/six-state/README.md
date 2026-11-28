# 六态单元测试 fixture（全部是真实响应原体）

来源：`analysis/source-failure-modes-2026-11-14/raw/`（2026-11-14 实测，143 条里的 13 条）。
这些文件是**逐字节复制**的原始响应；没有手搓的假响应。sha256 是复制后文件自身的哈希，
用于确认 fixture 没有被改动；原始采集记录见 `analysis/source-failure-modes-2026-11-14/requests.jsonl` 的 `raw_file` 列。

| fixture | 原始 raw 文件 | HTTP | 字节 | sha256 | 期望六态 |
|---|---|---|---|---|---|
| `data-wheatomics-detail.bin` | `0127_wheatomics_wheatomics_gene_detail_P_r1.bin` | 200 | 2430 | `1dd26245ee9942539aa01fe45d46917f3901f333dbb00a19820143a8d8791a53` | `DATA` |
| `confirmed-uniprot-entry.bin` | `0114_uniprot_uniprot_get_entry_N_r1.bin` | 404 | 88 | `9a62db139e3514527ae5c1c80235c31ce9670806daad3585a5faa284a5313eee` | `NO_DATA_CONFIRMED` |
| `confirmed-string-partners.bin` | `0107_string_string_interaction_partners_N_r1.bin` | 404 | 589 | `bdbc943a3c355ef0f1f3b268a1aadb197d9e23c32f2bf9b2099d995211671344` | `NO_DATA_CONFIRMED` |
| `sentinel-gwh-assembly-all-null.bin` | `0037_gwh_gwh_assembly_lookup_N_r1.bin` | 200 | 364 | `3f960396b305e50a39ee5f3e818026cd9db0353d749eeb229fdc8e2c317319e6` | `NO_DATA_SENTINEL` |
| `sentinel-icg-species-code.bin` | `0072_icg_icg_lookup-species-_N_r1.bin` | 200 | 55 | `7db7dfa07b4d271cd686d97675a94a5409aa2eb2d031cb5b354c29438b3baeac` | `NO_DATA_SENTINEL` |
| `sentinel-wheatomics-total-zero.bin` | `0135_wheatomics_wheatomics_search_known_genes_N_r1.bin` | 200 | 139 | `2e72ec6153108ef8989aead72a41c67280e6e5ae3ba79b74309ecaaf5951367f` | `NO_DATA_SENTINEL` |
| `ambiguous-ic4r-gene-zero-bytes.bin` | `0051_ic4r_ic4r_gene_N_r1.bin` | 200 | 0 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` | `AMBIGUOUS_NO_DATA` |
| `ambiguous-gramene-empty-array.bin` | `0023_gramene_gramene_gene_N_r1.bin` | 200 | 5 | `2ba33ca0557f1bb5b7ba88d67f9d0093c7185a36ec51fe2b7bd9372d3e001d6d` | `AMBIGUOUS_NO_DATA` |
| `ambiguous-scod-empty-page.bin` | `0086_scod_scod_gene_region_N_r1.bin` | 200 | 89 | `513af86fe5397c0d2bb039cb28eb9f1f35735f221e6ee61f53752260d3760d3a` | `AMBIGUOUS_NO_DATA` |
| `ambiguous-unmatched-404-html.bin` | `0038_gwh_gwh_assembly_lookup_EE1_r1.bin` | 404 | 19608 | `88ca69bbaaa049e9dd3ba4706744b30bd1e8b4db89706be268e69a455d522ca1` | `AMBIGUOUS_NO_DATA` |
| `ambiguous-wheatomics-not-found.bin` | `0129_wheatomics_wheatomics_gene_detail_EE1_r1.bin` | 404 | 22 | `37ec4665a8102d115ffd1ac20dae94c98b4dac64b0c1a68228aa2a531caeb35d` | `AMBIGUOUS_NO_DATA` |
| `ambiguous-uniprot-spring-404.bin` | `0115_uniprot_uniprot_get_entry_EE1_r1.bin` | 404 | 99 | `ed6128d19f563f2d73aa34bee383905cdd6be7d75d742aa78011859ef993b8f3` | `AMBIGUOUS_NO_DATA` |
| `unreachable-strawberry-502.bin` | `0149_strawberry_strawberry_gene_lookup_N_r1.bin` | 502 | 5088 | `785aced28b421eee62ebedde23ec7c2078b405ca0d4496448c6fdb1efb02a3e9` | `UPSTREAM_UNREACHABLE` |

`PARAM_ERROR` 没有 fixture：它的定义就是「本地校验失败、不发请求」，不存在上游响应。
单测用真实工具 + 缺必填参数触发，并断言 fetcher 调用次数为 0。
