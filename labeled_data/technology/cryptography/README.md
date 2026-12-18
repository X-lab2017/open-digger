# Cryptography · 密码学

[OpenLandscape](https://open-share.cn/insight/open-landscape?domain=cryptography) · [领域数据](https://oss.open-digger.cn/technology/cryptography/meta.json) · [算法词表](https://oss.open-digger.cn/technology/cryptography/algorithms.tsv) · [项目证据](https://oss.open-digger.cn/technology/cryptography/evidence.tsv) · [上游覆盖清单](https://oss.open-digger.cn/technology/cryptography/coverage.tsv)

## 范围与分类

2026-12-18 的快照包含 304 个项目。以 [Crypto-cbom 的固定版本](https://github.com/TheLabLens/crypto-cbom/tree/266afacb9c7ca8dd6152ffff38ab2935624da355) 为基底，核对了 247 个项目的 647 条仓库记录，匹配到 245 个项目。另从 GitHub 公开检索及现有标签补入 59 个基础库、协议和应用。检索主题包括 cryptography、post-quantum-cryptography、homomorphic-encryption、zero-knowledge-proofs、secure-multi-party-computation、encryption 和 TLS。候选项按项目用途和官方仓库复核，不按星数直接入库。

| Tech-1 | Tech-2 数 | 项目数 | 关注点 |
| --- | ---: | ---: | --- |
| 密码算法与基础库 | 4 | 24 | 通用库、编程接口、专用原语和后量子实现 |
| 隐私计算与零知识证明 | 5 | 41 | 同态加密、多方计算、证明系统、可验证执行和隐私应用 |
| 通信与数据保护 | 4 | 17 | TLS、加密存储、消息、证书与签名 |
| 分布式账本 | 5 | 86 | 支付、隐私链和基础网络 |
| 扩容与跨链互操作 | 5 | 68 | 交易验证、通道、消息和资产桥 |
| 钱包与密钥托管 | 3 | 23 | 钱包、智能账户和密钥托管 |
| 金融协议与开发工具 | 4 | 45 | 交易客户端、合约、验证者和开发设施 |

每个项目按主要用途归入一个分组。技术标签只引用规范项目标签。OpenRank 按所列仓库或组织统计，代表开源活动影响力，不反映算法强度、实际使用量或安全性。

[coverage.tsv](coverage.tsv) 保留全部上游项目 ID。仓库迁移按 GitHub ID 解析。Nitro、Optimism 和 Linea 共用代码各只计入一个项目。Deri Chain、Superseed 和 Xai 采用各自的应用或节点工具。Linea Prover 以 gnark 和 gnark-crypto 为代表。无法访问原仓库时，anetaBTC、Lit Protocol、Loopring、Meson 和 zkMove 使用仍可核实的同项目代码，包含历史客户端。ShadeCash 与 Sherpa Cash 暂无可核验的独立官方仓库，仅保留在清单。

## 如何读算法元数据

- 在领域、分组和项目的 `meta.cryptography.algorithms` 中使用 [algorithms.tsv](algorithms.tsv) 的稳定 ID，按字典序去重。分组取子标签并集。除算法外，词表还包括曲线、承诺、证明系统和派生标准。SHA3-256 与 Keccak-256、Kyber 与 ML-KEM、Dilithium 与 ML-DSA 分开记录。
- 项目的 `cbom_project` 可选，用于关联原始目录。`evidence` 汇总证据类型。[evidence.tsv](evidence.tsv) 为每一对项目和原语提供一条代表性来源，可按 label、algorithm 连接。
- `declaration` 为高置信度官方声明。`source` 为固定提交中的源码线索，包括手工补查及上游 T3 生产范围匹配。排除已知不可达、第三方内嵌、低置信度及可识别的测试、样例、基准、模拟合约和词表等误报。部分中置信度规则仅在具名匹配时采纳。`onchain` 为高置信度链上记录。`project` 为补充项目官方仓库记录的代表性能力。
- `unconfirmed` 和空数组表示缺少直接证据。某个客户端、工具、合约或历史版本中的代码出现相应原语，不能据此推断主网运行路径、默认配置或整个产品的行为。源码规则仍可能误报或漏报。仅由包依赖推测的能力留在独立的[制品参考文档](../../../docs/cryptography/README.md)中。

## Attribution and reuse

Crypto-cbom © 2026 TheLabLens / Crypto-cbom contributors. Project selection, identifiers and evidence mappings adapted from [the source snapshot](https://github.com/TheLabLens/crypto-cbom/tree/266afacb9c7ca8dd6152ffff38ab2935624da355/data). See [upstream notices and third-party credits](https://github.com/TheLabLens/crypto-cbom/blob/266afacb9c7ca8dd6152ffff38ab2935624da355/NOTICE).

The adapted catalog and cryptography mappings are shared under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Changes include reclassification, GitHub identity resolution, evidence filtering, additional projects and normalization. Existing OpenDigger metrics, third-party code and marks retain their respective terms. Inclusion implies no endorsement.
