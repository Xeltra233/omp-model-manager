# omp-model-manager

[English](./README.en.md) · 简体中文

[![OMP](https://img.shields.io/badge/OMP-%3E%3D19.2.1-6f42c1)](https://github.com/can1357/oh-my-pi)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](./LICENSE)
[![Upstream](https://img.shields.io/badge/upstream-pi--model--manager-2f81f7.svg)](https://github.com/Qihuanxishini/pi-model-manager)

面向 [OMP (Oh My Pi)](https://github.com/can1357/oh-my-pi) 的终端 TUI 交互式模型与自定义接入点管理器。

> 📌 **项目声明**：本项目是 [pi-model-manager](https://github.com/Qihuanxishini/pi-model-manager)（作者 [@Qihuanxishini](https://github.com/Qihuanxishini)）针对 **OMP (Oh My Pi)** 生态的**移植与适配版**。衷心感谢原作者为社区带来的优秀设计！

---

## 为什么需要 omp-model-manager？

在 OMP (Oh My Pi) 原生设计中，添加和维护第三方大模型或中转服务商接入点通常只能通过手动编辑 `~/.omp/agent/models.yml` 文件。手动手写 YAML 配置既繁琐又极易出现缩进格式错误、模型 ID 遗漏、协议类型选错等问题。

`omp-model-manager` 将强大的终端交互式面板带入了 OMP：
- 🚀 **交互式 TUI 管理**：在终端中图形化查看、新增、编辑、删除接入点与模型。
- 🔄 **YAML + JSON 双向原子持久化**：优先无缝读写 OMP 主推的 `models.yml` 格式，同时原子同步 `models.json`，确保 OMP 原生命令（如 `omp models`、`/model`、`--models`）开箱即用。
- 🔍 **一键拉取上游模型**：支持在线探测上游 OpenAI、Anthropic、Google 服务并自动获取可用模型 ID 列表。
- 🛡️ **请求头与客户端身份模拟**：内置 Codex CLI、Claude Code 和 OpenCode 请求头，支持自动推荐和自定义模板。
- 🌐 **接入点级独立代理**：为特定 API 独立开启 HTTP/HTTPS 代理转发，不污染宿主全局网络。
- ⚡ **事务性与高可用性**：内置跨进程文件锁、崩溃自动恢复、失效模型自动救援提示，杜绝半写入配置损坏。

---

## 界面预览

```text
────────────────────────────────────────────────────────────────────────────────────────
/omp-model-manager
4 接入 · 5 模型 · 0 内置抓包 · 0 自定义请求头

  接入                API          模型  请求头           代理    认证    状态
❯ OpenAI (openai)     Responses       2  Auto→Codex       direct  env     ready
  Claude (claude)     Claude          1  ClaudeCode       direct  env     ready
  Gemini (gemini)     Gemini          1  Auto→不添加      direct  env     ready
  Local vLLM (local)  Chat            1  Off              proxy   key     ready

────────────────────────────────────────────────────────────────────────────────────────
OpenAI (openai)
  endpoint  https://api.openai.com/v1
  proxy     direct
  api       Responses · headers Auto→Codex · auth env
  models    gpt-5.6-sol, gpt-5.6-terra

↑↓ 选择   Enter 进入   N 新建接入   D 删除接入   H 请求头   L 切换语言   Esc 退出   / 搜索
────────────────────────────────────────────────────────────────────────────────────────
```

---

## 安装与使用

要求 **OMP 19.2.1 或更新版本**。插件使用当前 TUI 的键盘解码与文本宽度接口，不再依赖旧版 `CURSOR_MARKER`、`Key` 或 `BorderedLoader` 导出。

### 安装方式

#### 方式一：OMP 指令一键安装（推荐）

在终端中直接执行：
```bash
omp install github:Xeltra233/omp-model-manager
```
或使用 plugin 命令：
```bash
omp plugin install github:Xeltra233/omp-model-manager
```

#### 方式二：克隆到扩展目录本地加载
```bash
git clone https://github.com/Xeltra233/omp-model-manager.git ~/.omp/agent/extensions/omp-model-manager
```


### 更新插件

已通过 `omp plugin install` 安装的，直接升级：
```bash
omp plugin upgrade
```
只升级指定插件：
```bash
omp plugin upgrade omp-model-manager
```
先看会做什么，不实际执行：
```bash
omp plugin upgrade --dry-run
```

方式二（克隆到扩展目录）安装的，用 git 拉取：
```bash
git -C ~/.omp/agent/extensions/omp-model-manager pull
```

升级后重启 OMP。启动时会自动把 `models.yml` 里 managed 模型的请求头与 compat 收敛到当前版本生成的值，并刷新当前会话已选中的模型，无需手动改配置或重新保存接入。

> 升级到包含 Codex 客户端伪装的版本后，`~/.omp/agent/models.yml` 中 `openai-responses` + codex-cli profile 的接入点会自动从旧指纹（如 `codex-tui/0.149.1`）改写为 `codex_cli_rs/0.177.4`，并补上 `compat.promptCacheSessionHeader: session-id`。
### 启动命令

在 OMP 对话交互模式下，输入以下任意命令即可打开管理面板：
- `/omp-model-manager`（主命令）
- `/model-manager`（兼容别名）
- `/omm`（快捷别名）

---

## 核心功能特性

### 1. OMP 双配置持久化规范 (`models.yml` + `models.json`)
- **权威来源**：在 OMP 中，模型配置的权威存储位于 `~/.omp/agent/models.yml`。
- **自动双写**：任何在 TUI 中的创建、修改、重命名或删除，均会在事务锁保护下原子更新 `models.yml` 与 `models.json`。
- **即时刷新**：保存后立即同步当前 OMP 会话模型目录，无需频繁重启客户端。

### 2. 交互式接入与模型编辑
- 支持配置 API 协议类型：
  - `openai-responses` (OpenAI Responses 规范)
  - `openai-completions` (OpenAI Chat Completions 规范)
  - `anthropic-messages` (Anthropic Messages 规范)
  - `google-generative-ai` (Google Gemini 规范)
- 自动探测：连接测试上游 API 并拉取全部可用模型 ID，无需手工核对。
- 细粒度参数：独立调整输入多模态支持（文本/视觉）、Reasoning/Thinking 协议开关、上下文窗口大小、最大 token 数。
- **图片上限**（OMP 19.7.0 实测）：在 `/omm` 首页按 `I`，可以把每次请求的默认上限从 5 张调大，或选「不限制张数」（`fallbackImageCountBudget: off`）。仅对没有模型或接入地址专用规则的请求生效。若只想调整一个模型，开启「视觉支持」，在「图片上限」输入正整数（`imageCountBudget`），按 `Ctrl+S` 保存；选「跟随 OMP」可清除覆盖。计数包含对话历史中的图片。取消默认张数限制不会解除请求大小或上游限制。
- OpenAI Responses 模型的 **Fast mode** 可选关闭（默认）、Fast（`priority`）或 [Ultra Fast](https://developers.openai.com/api/docs/guides/ultrafast-mode)（`ultrafast`，费用更高，需要上游支持）。
- **WebSocket** 默认开启，已有托管 Responses 模型也适用。仍填写 HTTP(S) API 根地址。握手失败，或首条消息报 503、明确拒绝 WebSocket 时，自动回退一次 HTTP 流式请求。已收到响应创建或输出事件后不再重发。可在模型编辑器单独关闭，与加速档位互不影响。

### 3. 完整思考深度与协议自适应（Thinking Levels）
- **完整 7 档深度支持**：支持 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 完整等级梯队，默认全部开放可用，不再因模型名模式或内置规则在界面中隐式裁剪。
- **协议映射与直通**：全量等级（minimal, low, medium, high, xhigh, max）完全原样直通至模型与上游端点，不做任何静默降级或拦截。
- **自定义映射（`thinkingLevelMap`）**：支持在模型中自定义特定等级发给上游的真实参数字符串，例如：
  ```yaml
  thinkingLevelMap:
    max: "high"
  ```
- **平滑兼容升级**：自动迁移旧版本自动生成的限制性配置（如历史遗留的 `minimal: null` 或 `xhigh/max: null`），无缝升级为全部开放。
- **Anthropic 协议强制**：OMP 的 `thinking.mode`（`anthropic-adaptive` / `budget`）按官方 per-model 表自动对齐——Claude 4.7+、Fable/Mythos 5、Sonnet 5 系列只接受 adaptive，Claude 4.5 及更早只接受 extended；只接受单一协议的模型在编辑器里标注“模型强制”，启动时自动迁移旧配置。

### 4. 请求头 Profile 与客户端身份模拟
- 内置 Codex CLI、Claude Code 和 OpenCode 请求头模板。
- 在「编辑接入 → 请求头」手选 **OpenCode**，四种协议共用 [OpenCode CLI v2.6.6](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/model-request.ts#L540-L549) 的请求头格式。项目标识按工作目录生成，会话标识随 OMP 会话更新，父子会话和分支共享来源的缓存路由。动态字段不写入模型配置；「快速模板」仅复制静态头。自动推荐、认证和请求体不变。
- OMP 的 Anthropic Messages 适配器仍可能附带 `x-app` 等宿主字段。官方服务和明确禁止覆盖请求头的接入可能保留宿主的 User-Agent。
- OpenAI Responses 手选 Codex 或自动推荐为 Codex 时，接入编辑器会标注「自动补全 Codex 指纹（请求头与请求体）」。Chat Completions 只应用请求头模板，不补充 Codex 请求体元数据。
- 支持用户自定义持久化请求头 Profile，并在接入点间灵活复用。

### 5. 接入点本地代理转发
- 支持为特定接入点单独配置 HTTP/HTTPS 代理（如 `http://127.0.0.1:7890`）。
- 插件仅在本地动态建立轻量级代理路由，对非代理接入点零性能损耗。

---

## 配置文件路径

| 文件 | 作用 |
| --- | --- |
| `~/.omp/agent/models.yml` | OMP 首要原生模型配置文件（YAML 格式，人类可读） |
| `~/.omp/agent/models.json` | OMP 兼容器配置备份（JSON 格式） |
| `~/.omp/agent/extensions/omp-model-manager/state.json` | 插件元数据（请求头 Profile、抓包捕获、代理状态等） |
| `~/.omp/agent/settings.json` | OMP 用户偏好与 `enabledModels` 模型白名单 |

---

## 开发与测试

本项目采用 Node.js / Bun 双兼容测试体系：

```bash
# 运行完整单元与回归测试套件（64 项测试）
npm test
# 或使用 Bun
bun test
```

---

## 致谢与许可 (Credits & License)

- 本项目基于 [pi-model-manager](https://github.com/Qihuanxishini/pi-model-manager) 进行深度移植与 OMP 适配，原作者为 [Qihuanxishini](https://github.com/Qihuanxishini)。
- 本项目继承使用 **GNU Affero General Public License v3.0 (AGPL-3.0)** 开源。详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。

---

## 友情链接 (Friendly Links)

- [LINUX DO](https://linux.do) - 新的开源与技术交流社区（真诚、友善、团结、专业）
