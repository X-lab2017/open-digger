# 密码制品与依赖关系备查

本目录和 [OpenDigger 密码学标签](../../labeled_data/technology/cryptography/README.md) 分开维护。统计以 [Crypto-cbom 固定快照](https://github.com/TheLabLens/crypto-cbom/tree/266afacb9c7ca8dd6152ffff38ab2935624da355/data) 为准。包在锁文件中出现，只能说明存在依赖线索。版本、特性开关、构建目标和执行路径都会影响实际调用。

## 数据表

- [packages.tsv](packages.tsv) 汇总 888 个制品的 Package URL（PURL）、生态、上游仓库、涉及的项目数和仓库记录数、按类型统计的观测次数，以及制品映射到的候选原语。能力 ID 沿用[上游完整词表](https://github.com/TheLabLens/crypto-cbom/blob/266afacb9c7ca8dd6152ffff38ab2935624da355/data/algorithms.yaml)。同一包的多个特性可能对应不同原语。
- [project-packages.tsv](project-packages.tsv) 保留 247 个项目，按项目合并多仓库、多清单和多个版本的观测，得到 16,053 个去重的项目与制品组合。observed_purls 按逗号拆分，短横线表示未观测到映射制品。用 cbom_project 连接[项目清单](../../labeled_data/technology/cryptography/coverage.tsv)，再按 PURL 连接制品表。
- 232 个项目的 567 条仓库记录中发现 844 个制品。其余 44 个制品只在映射表中出现，保留以便后续扫描。新补充的 GitHub 项目未参与这次上游依赖扫描。

| 生态 | 制品目录 | 已观测 |
| --- | ---: | ---: |
| Cargo | 392 | 364 |
| npm | 327 | 320 |
| Go | 110 | 108 |
| PyPI | 26 | 22 |
| C/C++ | 14 | 11 |
| Solidity | 10 | 10 |
| Maven | 6 | 6 |
| CocoaPods | 3 | 3 |
| 合计 | 888 | 844 |

## 复核路径

以 `pkg:cargo/sha2` 为例，先查项目和制品表，再到 [Cargo 映射](https://github.com/TheLabLens/crypto-cbom/blob/266afacb9c7ca8dd6152ffff38ab2935624da355/data/libs/cargo.yaml) 核对模块及证据。该制品提供多种 SHA-2 变体，单凭 PURL 无法确定调用了哪一种。

[清单观测](https://github.com/TheLabLens/crypto-cbom/blob/266afacb9c7ca8dd6152ffff38ab2935624da355/data/scans/manifests.jsonl) 共 54,837 条。direct 10,061 条，transitive 22,046 条，unresolved 22,471 条，submodule 240 条，vendored 19 条。以 repo_id、scanned_commit_sha、manifest_path 和 package_purl 回查版本与清单。开发、测试和文档依赖都可能出现。未解析的关系应保持未知。

[锁文件依赖边](https://github.com/TheLabLens/crypto-cbom/blob/266afacb9c7ca8dd6152ffff38ab2935624da355/data/scans/dep_chain_edges.jsonl) 共 57,419 条，按同一仓库、提交和清单连接 parent_purl 与 child_purl。后续若要导入制品库，应保留版本、依赖类型、来源提交、证据和功能开关，独立于项目标签。清单观测数与依赖边数的含义不同，不做加总。

## 数据署名

Crypto-cbom © 2026 TheLabLens / Crypto-cbom contributors。[上游声明和第三方署名](https://github.com/TheLabLens/crypto-cbom/blob/266afacb9c7ca8dd6152ffff38ab2935624da355/NOTICE)。本目录基于上游数据重新分组、去重和统计，衍生表格沿用 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)。
