# Agentic AI 项目 logo

核对日期：2026-12-06。标签基线：`9e9b88dd`。

294 个去重项目／实体标签中，83 个线上地址已存在，新增 170 套本地图片，41 个跳过。新增素材尚未上传 OSS。

## 文件与来源

- `logos_origin/`：按 canonical label 标识符保存的 PNG 原图，不裁切、不去背景、不改色。
- `logos_sources/`：原始素材为 SVG、JPEG、WebP 或 GIF 时保留的原文件；对应 PNG 由原文件直接转换，没有预先缩放。GIF 成品使用首帧。
- `logos/`：240 × 240 RGBA PNG，等比例居中，保留原图的透明或不透明背景。
- `agentic_ai_logo_manifest.json`：全部 294 个标签的状态、新增素材的下载地址、官方来源页面、原始尺寸和 SHA-256。
- `agentic_ai_logo_review/contact-sheet-1.jpg` 至 `contact-sheet-4.jpg`：170 个处理后 logo 的联系表，分别在白色与深灰色背景下展示。

例如，`:companies/block/goose` 使用 `logos_origin/companies/block/goose.png` 与 `logos/companies/block/goose.png`。YAML 无需增加图片字段。

素材来自项目官方仓库、项目官网，或 label 明确关联的官方 GitHub 组织头像。未使用个人头像代替项目标识。未覆盖已经存在的线上 logo，未把截图、赞助商标识或无关品牌图片作为项目 logo。

个别官方标识只能找到较小尺寸；原始尺寸保留在清单中。成品的统一尺寸不表示原图具有同等分辨率。联系表仅供检查，不作为原始素材。

## 重新处理

源代码是 `../src/local/process_logos.ts`。运行 `npm run build` 后，在仓库根目录执行：

```bash
node lib/local/process_logos.js
```

处理器遍历 `logos_origin/` 中的 PNG，并以相同相对路径写入 `logos/`。不会修改原图。

按仓库维护说明，发布使用 `local_files/upload_open_digger_logos.sh`，会同步整个成品目录到三个 OSS 目标。但本 checkout 没有该上传脚本，本次也没有重建上传配置或执行上传。

## 跳过的项目

以下项目仍保留缺失状态。这表示本轮检索未确认合适素材，不表示项目永远没有 logo。

| Label | 项目 | 原因 |
|---|---|---|
| `:companies/alibaba/ms_swift` | ms-swift | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/antgroup/seekdb` | SeekDB | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:companies/anthropic/skills` | Agent Skills | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/bytedance/trae_agent` | Trae Agent | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/codebuff/freebuff` | Freebuff | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/deepseek/deepep` | DeepEP | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/deepseek/dsh_superagent_prototype` | DeepSeek Superagent Prototype | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/github/copilot_cli` | GitHub Copilot CLI | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/huggingface/text_generation_inference` | Text Generation Inference | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/microsoft/graphrag` | GraphRAG | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/microsoft/onnxruntime` | ONNX Runtime | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/microsoft/skill_opt` | SkillOpt | 仅找到产品照片、架构图或其他非项目标识图片；未收录。 |
| `:companies/mistral_ai/mistral_vibe` | Mistral Vibe | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/nomic/gpt4all` | GPT4All | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:companies/nvidia/cudf` | cuDF | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:companies/nvidia/megatron` | Megatron | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/nvidia/nccl` | NCCL | 候选为相关项目、合作伙伴或赞助商标识；未作为本项目 logo 收录。 |
| `:companies/nvidia/nemo` | NeMo | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:companies/nvidia/skill_spector` | SkillSpector | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/nvidia/transformer_engine` | Transformer Engine | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:companies/openai/openai_agents_python` | OpenAI Agents Python | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:companies/openai/parameter_golf` | Parameter Golf | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/unitree/unitree_mujoco` | Unitree MuJoCo | 仅找到产品照片、架构图或其他非项目标识图片；未收录。 |
| `:companies/unitree/unitree_rl_gym` | Unitree RL Gym | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/unitree/unitree_rl_lab` | Unitree RL Lab | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/vercel/agent_browser` | Agent Browser | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:companies/vercel/ai` | Vercel AI SDK | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:projects/autoresearch` | AutoResearch | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:projects/cli_proxy_api` | CLIProxyAPI | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:projects/codebase_memory_mcp` | Codebase Memory MCP | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:projects/oh_my_claudecode` | Oh My ClaudeCode | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:projects/oh_my_codex` | Oh My Codex | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:projects/one_api` | one-api | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:projects/openclaude` | OpenClaude | 候选为相关项目、合作伙伴或赞助商标识；未作为本项目 logo 收录。 |
| `:projects/pgvector` | pgvector | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:projects/spring_ai` | Spring AI | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:projects/stable_diffusion_webui` | stable-diffusion-webui | 未找到可验证、适合用作项目标识的官方图片；保留缺失。 |
| `:projects/vibe_kanban` | Vibe Kanban | 候选为公司／其他产品品牌、通用头像或模板图；未作为该项目专属 logo 收录。 |
| `:projects/xiaozhi_esp32` | xiaozhi-esp32 | 仅找到产品照片、架构图或其他非项目标识图片；未收录。 |
| `:universities/princeton/mini_swe_agent` | mini-SWE-agent | 候选为相关项目、合作伙伴或赞助商标识；未作为本项目 logo 收录。 |
| `:universities/thu/kvcache/mooncake` | Mooncake | 候选为相关项目、合作伙伴或赞助商标识；未作为本项目 logo 收录。 |

已检查全部新增图片的 label 路径、原始文件哈希、原图／成品配对、240 × 240 RGBA 格式，并逐项检查联系表。
