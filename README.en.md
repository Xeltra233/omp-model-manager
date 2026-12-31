# omp-model-manager

English · [简体中文](./README.md)

[![OMP](https://img.shields.io/badge/OMP-%3E%3D19.2.1-6f42c1)](https://github.com/can1357/oh-my-pi)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](./LICENSE)
[![Upstream](https://img.shields.io/badge/upstream-pi--model--manager-2f81f7.svg)](https://github.com/Qihuanxishini/pi-model-manager)

An interactive TUI model and custom provider manager for [OMP (Oh My Pi)](https://github.com/can1357/oh-my-pi).

> 📌 **Project Notice**: This project is a port and adaptation of [pi-model-manager](https://github.com/Qihuanxishini/pi-model-manager) (authored by [@Qihuanxishini](https://github.com/Qihuanxishini)) for the **OMP (Oh My Pi)** ecosystem. Huge thanks to the original author for the excellent design!

---

## Why omp-model-manager?

In OMP (Oh My Pi), adding and maintaining custom model providers normally requires manually editing the YAML file `~/.omp/agent/models.yml`. Hand-writing YAML configuration is cumbersome, error-prone (indentation, typos, missing IDs, mismatched protocols), and lacks real-time validation.

`omp-model-manager` introduces an interactive terminal TUI dashboard to OMP:
- 🚀 **Interactive TUI Management**: Graphically browse, add, edit, and delete providers and models within your terminal.
- 🔄 **YAML + JSON Dual Atomic Persistence**: Reads and writes OMP's primary `models.yml` format while synchronizing `models.json` atomically. Native OMP commands (`omp models`, `/model`, `--models`) work seamlessly out-of-the-box.
- 🔍 **Upstream Model Discovery**: Query upstream OpenAI, Anthropic, or Google endpoints to fetch available model IDs with one click.
- 🛡️ **Request Headers & Client Impersonation**: Built-in header profiles for Codex CLI, Claude Code, and OpenCode, with support for custom profiles.
- 🌐 **Per-Provider Local Proxy**: Route specific providers through custom HTTP/HTTPS proxies without modifying system-wide environment variables.
- ⚡ **Transactional Resilience**: Multi-file transaction locks, automatic crash recovery, and model rescue on deletion or rename.

---

## Preview

```text
────────────────────────────────────────────────────────────────────────────────────────
/omp-model-manager
4 providers · 5 models · 0 captures · 0 custom header profiles

  Provider            API          Models  Headers          Proxy   Auth    Status
❯ OpenAI (openai)     Responses         2  Auto→Codex       direct  env     ready
  Claude (claude)     Claude            1  ClaudeCode       direct  env     ready
  Gemini (gemini)     Gemini            1  Auto→None        direct  env     ready
  Local vLLM (local)  Chat              1  Off              proxy   key     ready

────────────────────────────────────────────────────────────────────────────────────────
OpenAI (openai)
  endpoint  https://api.openai.com/v1
  proxy     direct
  api       Responses · headers Auto→Codex · auth env
  models    gpt-5.6-sol, gpt-5.6-terra

↑↓ Select   Enter Open   N New Provider   D Delete   H Headers   L Language   Esc Exit   / Search
────────────────────────────────────────────────────────────────────────────────────────
```

---

## Installation & Usage

Requires **OMP 19.2.1 or later**. The plugin uses the current TUI key decoder and text-width APIs instead of the removed `CURSOR_MARKER`, `Key`, and `BorderedLoader` exports.

### Installation

#### Option 1: One-Line Command Install (Recommended)
```bash
omp install github:Xeltra233/omp-model-manager
```
or using the plugin command:
```bash
omp plugin install github:Xeltra233/omp-model-manager
```

#### Option 2: Clone to Local Extensions Directory
```bash
git clone https://github.com/Xeltra233/omp-model-manager.git ~/.omp/agent/extensions/omp-model-manager
```

### Updating

If installed via `omp plugin install`:
```bash
omp plugin upgrade
```
Upgrade a single plugin:
```bash
omp plugin upgrade omp-model-manager
```
Preview without applying:
```bash
omp plugin upgrade --dry-run
```

If installed via cloning (Option 2), pull with git:
```bash
git -C ~/.omp/agent/extensions/omp-model-manager pull
```

Restart OMP after upgrading. On startup the plugin converges the request headers and compat of managed models in `models.yml` to the values the current version generates and refreshes the active model in the current session, so no manual config edits or provider re-saves are needed.

> After upgrading to a version that includes the Codex client disguise, `openai-responses` + codex-cli profile providers in `~/.omp/agent/models.yml` are rewritten automatically from the old fingerprint (e.g. `codex-tui/0.149.1`) to `codex_cli_rs/0.177.4`, and gain `compat.promptCacheSessionHeader: session-id`.

### Launch Commands

In OMP interactive mode, use any of the following slash commands:
- `/omp-model-manager` (Primary command)
- `/model-manager` (Compatibility alias)
- `/omm` (Short alias)

---

## Key Features

### 1. OMP Dual Persistence Specification (`models.yml` + `models.json`)
- **Authoritative Source**: In OMP, models are stored primarily in `~/.omp/agent/models.yml`.
- **Atomic Synchronization**: Any changes made via the TUI are transactionally written to both `models.yml` and `models.json`.
- **Live Refresh**: Immediately registers updated catalog entries into the active OMP session without requiring a restart.

### 2. Provider & Model Editing
- Supported protocols:
  - `openai-responses` (OpenAI Responses)
  - `openai-completions` (OpenAI Chat Completions)
  - `anthropic-messages` (Anthropic Messages)
  - `google-generative-ai` (Google Gemini)
- Probe & Pick: Test connection and retrieve remote model IDs directly from the form.
- Fine-grained controls: Multimodal capabilities (vision), reasoning/thinking modes, context window sizes, token limits.
- **Image limit** (tested with OMP 19.7.0): Press `I` on the `/omm` dashboard to raise the default of 5 images per request or choose **Unlimited** (`fallbackImageCountBudget: off`). This applies only when neither the model nor the host has a specific rule. To override one model, enable **Vision input**, set **Image limit** to a positive integer (`imageCountBudget`), and press `Ctrl+S`. Choose **Inherit from OMP** to remove the override. Images from chat history count. Request size and upstream limits still apply.
- **Fast mode** for OpenAI Responses: Off (default), Fast (`priority`), or [Ultra Fast](https://developers.openai.com/api/docs/guides/ultrafast-mode) (`ultrafast`, higher cost, requires upstream support).
- **WebSocket** is on by default for new and existing managed Responses models. Keep the HTTP(S) base URL. A failed handshake or an initial error reporting 503 or unsupported WebSocket triggers one HTTP streaming fallback. Requests are not replayed after a response creation or output event. Turn WebSocket off per model independently of the speed tier.

### 3. Comprehensive Thinking Levels & Protocol Adaptation
- **Full 7-Level Ladder**: Supports `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. All levels are unlocked by default and never silently pruned by built-in model regexes or protocol presets.
- **Protocol Mapping & Passthrough**: All reasoning levels (minimal, low, medium, high, xhigh, max) are passed verbatim to upstream models and endpoints without any artificial interception or downgrades.
- **Anthropic protocol pinning**: OMP's `thinking.mode` (`anthropic-adaptive` / `budget`) follows the official per-model table — Claude 4.7+, Fable/Mythos 5, and Sonnet 5 families accept only adaptive, while Claude 4.5 and earlier accept only extended. Models with a single supported protocol are marked as model-required in the editor, and stale configs are migrated at startup.
- **Custom Mapping via `thinkingLevelMap`**: You can map any local level to arbitrary upstream parameter values:
  ```yaml
  thinkingLevelMap:
    max: "high"
  ```
- **Seamless Migration**: Stored configurations containing legacy null limits (e.g. historical `minimal: null` or `xhigh/max: null`) are smoothly upgraded upon loading.

### 4. Request Header Profiles
- Choose **OpenCode** under **Edit provider → Headers** to use the [OpenCode CLI v2.6.6](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/model-request.ts#L540-L549) header format across all four APIs. The working directory determines the project ID. Session IDs follow OMP sessions; children and forks share their source’s cache affinity. Dynamic fields stay out of model files. Quick templates copy only static headers. Recommendations, authentication and request bodies are unchanged.
- OMP's Anthropic Messages adapter can still add host headers such as `x-app`. Official services and providers that explicitly disallow overrides may keep the host User-Agent.
- For OpenAI Responses, selecting Codex directly or via Recommended shows “Codex fingerprint: auto (headers + body)” in the provider editor. Chat Completions applies only the header template, without Codex body metadata.
- Create, manage, and assign reusable custom header profiles across multiple providers.

### 5. Per-Provider Proxy Routing
- Configure dedicated HTTP/HTTPS proxy URLs (e.g. `http://127.0.0.1:7890`) per provider.
- Lightweight local proxy daemon with on-demand routing.

---

## Configuration Paths

| File | Description |
| --- | --- |
| `~/.omp/agent/models.yml` | Primary native OMP models configuration (YAML) |
| `~/.omp/agent/models.json` | Fallback / compatibility OMP models configuration (JSON) |
| `~/.omp/agent/extensions/omp-model-manager/state.json` | Extension metadata (header profiles, captures, proxy routes) |
| `~/.omp/agent/settings.json` | User preferences and `enabledModels` filter |

---

## Testing

Comprehensive test suite (64 unit and regression tests) supporting Node.js and Bun:

```bash
# Run with Node.js
npm test

# Or run with Bun
bun test
```

---

## Credits & License

- Adapted and ported from [pi-model-manager](https://github.com/Qihuanxishini/pi-model-manager) by [Qihuanxishini](https://github.com/Qihuanxishini).
- Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for details.

---

## Friendly Links

- [LINUX DO](https://linux.do) - A friendly, professional, and vibrant technical community
