# Vega API

基于 Hono + TypeScript 的**多接口 AI API 网关**，以 Vercel AI SDK 为核心（部分流量走上游直连以降低 CPU），同时提供 OpenAI (`/v1/*`)、Google Gemini (`/v1beta/*`)、Anthropic Messages (`/anthropic/*`) 三种原生 API 接口。同一套应用可部署在 **Cloudflare Workers**（数据库 **D1**）、**Vercel**（数据库 **Neon PostgreSQL**）或 **Google Cloud Run**（Node 容器 + **Neon PostgreSQL**），通过环境变量自动切换。管理面板使用 SvelteKit + Tailwind CSS v4 构建。

## 目录

- [特性](#特性)
- [技术栈](#技术栈)
- [架构](#架构)
- [支持的 Provider](#支持的-provider)
- [三套 API 接口](#三套-api-接口)
  - [OpenAI 兼容 (`/v1/*`)](#1-openai-兼容-v1)
  - [Google Gemini 原生 (`/v1beta/*`)](#2-google-gemini-原生-v1beta)
  - [Anthropic Messages 原生 (`/anthropic/*`)](#3-anthropic-messages-原生-anthropic)
  - [认证方式汇总](#认证方式汇总)
  - [参数透传 (Extra Body)](#参数透传-extra-body)
- [环境变量](#环境变量)
  - [`VEGA_GOOGLE_TOOL_MODE` — Google/Vertex 工具调用路由](#vega_google_tool_mode--googlevertex-工具调用路由)
- [客户端 SDK 示例](#客户端-sdk-示例)
- [API 路由参考](#api-路由参考)
  - [完整路由表](#完整路由表)
  - [管理 API](#管理-api)
- [管理面板页面](#管理面板页面)
- [部署](#部署)
  - [部署到 Cloudflare Workers（D1）](#部署到-cloudflare-workersd1)
  - [部署到 Vercel（Neon）](#部署到-vercelneon)
  - [部署到 Google Cloud Run（Cloud Build + Neon）](#部署到-google-cloud-runcloud-build--neon)
- [安全设计](#安全设计)
- [D1 数据结构](#d1-数据结构)
- [开发](#开发)
  - [项目结构](#项目结构)
- [设计系统 — Code Dark](#设计系统--code-dark)
- [许可](#许可)

## 特性

- **三接口并行** — 同一后端应用同时提供 OpenAI、Gemini、Anthropic 三种标准 API（Cloudflare / Vercel / Google Cloud Run 三平台部署）
- **AI SDK + 直连混合驱动** — 基于 Vercel AI SDK v7 (`streamText`/`generateText`) 处理 Anthropic、Google/Vertex 工具回放与模型调试；OpenAI 兼容及 Google 无工具调用走上游直连（SSE 透传），兼顾正确性与低 CPU 消耗
- **全 Provider 互通** — 任一 provider 均可通过任一接口访问（如 OpenAI-format 请求路由到 Anthropic，Gemini-format 请求路由到 OpenAI）
- **4 种 Provider** — 支持 OpenAI、Google AI Studio、Vertex AI (JWT/API Key)、Anthropic
- **多密钥管理** — 支持创建多个 API 密钥，每个密钥可独立命名和追踪调用来源
- **每密钥配额与限流** — 可为每个密钥设置每日/每月调用次数与 Token 上限（`quota_calls`/`quota_tokens`），超出自动返回 429 `insufficient_quota`，面板实时显示用量进度
- **用量报表（ECharts）** — 概览页内置按日趋势、按模型、按密钥分组的可视化图表（Apache ECharts + Code Dark 主题），一键导出 CSV
- **故障转移 + 熔断器** — 可选开启：API 调用失败时自动尝试下一个可用 provider；连续失败触发熔断（阈值/冷却可配置），自动恢复探活
- **缓存追踪** — 自动记录上游 API 的缓存命中/未命中 token 数，在调用记录中展示
- **SvelteKit 管理面板** — 侧边栏 6 页面（概览 / 模型调试 / 路由拓扑 / 调用记录 / API 设置 / 设置），Code Dark 深色主题，可折叠侧边栏，响应式设计
- **模型调试 Playground** — 面板内置对话调试页，支持 Markdown + KaTeX 渲染、工具调用、流式输出
- **路由拓扑统计** — 面板内可视化各 API 接口的调用量、成功率、耗时分布，故障转移状态一目了然
- **调用记录增强** — 数据库持久化存储（D1/Neon），可配置显示栏位，单击记录查看完整详情，追踪密钥来源和缓存信息
- **安全设计** — API Key AES-GCM 加密存储、SHA-256 哈希快速匹配、登录限流（5 次失败 → 15 分钟封禁）、多种认证方式
- **流式支持** — 完整支持 SSE 流式响应（OpenAI/Gemini/Anthropic 三种 SSE 格式）
- **思考模式控制** — 支持 `thinking: { type: "disabled" }` 禁用推理（Anthropic/Google 通过 AI SDK 原生支持，DeepSeek 通过参数透传支持）
- **内容过滤兼容** — `content_filter` finish_reason 不会产生虚假 error chunk
- **请求保护** — 5MB 请求体限制，支持图片等多模态输入
- **模型自动发现** — 通过各提供商官方 API 并行获取可用模型列表

## 技术栈

| 层 | 技术 |
|----|------|
| 框架 | Hono (TypeScript) |
| AI 后端 | Vercel AI SDK v7 (`ai` + `@ai-sdk/google` + `@ai-sdk/anthropic`) + 上游兼容直连（SSE 透传） |
| 数据库 | Cloudflare D1 / Neon (PostgreSQL) |
| 前端 | SvelteKit + Tailwind CSS v4 + Lucide Icons (Code Dark 主题) + marked/katex + Apache ECharts（用量报表图表，按需引入 tree-shaking） |
| 加密 | Web Crypto API (AES-256-GCM、SHA-256) |
| 测试 | Vitest + @cloudflare/vitest-pool-workers |
| 部署 | Cloudflare: Wrangler + Workers Static Assets + GitHub Actions；Vercel: Node Serverless (`api/index.ts`) + Neon；Google Cloud Run: Node 容器 (`cloudrun/server.ts` + `Dockerfile`) + Cloud Build + Neon |

## 架构

```
客户端 (OpenAI SDK / Google GenAI SDK / Anthropic SDK / Cherry Studio / curl)
      │
      ▼
┌──────────────────────────────────────────────────────────────┐
│  Vega API 网关 (Hono) — Cloudflare Worker / Vercel / Cloud Run│
│                                                               │
│  SvelteKit SPA → /                                           │
│  OpenAI 兼容    → /v1/chat/completions, /v1/models           │
│  Gemini 原生    → /v1beta/models, :generateContent, :stream  │
│  Anthropic 原生 → /anthropic/v1/messages, /v1/models         │
│  管理 API       → /admin/*                                    │
│                                                               │
│  ┌──────────────────────────────────────────────────────┐    │
│  │      上游直连 (SSE 透传) — openai / google 无工具     │    │
│  │  AI SDK Provider 工厂 (ai-providers.ts)              │    │
│  │    Anthropic ─ @ai-sdk/anthropic                     │    │
│  │    Google    ─ @ai-sdk/google (工具回放 / 模型调试)   │    │
│  │    Vertex    ─ @ai-sdk/google (JWT/Key + baseURL 回退)│    │
│  │    streamText() / generateText() → 自动格式转换       │    │
│  └──────────────────────────────────────────────────────┘    │
│                                                               │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌────────────┐     │
│  │  OpenAI  │ │  Google  │ │  Vertex  │ │ Anthropic  │     │
│  │ (API Key)│ │(API Key) │ │ (JWT/Key)│ │ (API Key)  │     │
│  └──────────┘ └──────────┘ └──────────┘ └────────────┘     │
└──────────────────────────────────────────────────────────────┘
```

**混合路由**：`openai` 类型与 Google/Vertex 无工具调用走**上游兼容直连**（直接转发上游 OpenAI 兼容端点的 SSE，CPU 最低）；Anthropic、Google/Vertex **工具回放**（`VEGA_GOOGLE_TOOL_MODE=ai-sdk`，保证 Gemini 3 `thought_signature` 正确）与面板**模型调试**走 AI SDK 的 `streamText`/`generateText`，格式转换由 AI SDK 自动处理（详见下方 `VEGA_GOOGLE_TOOL_MODE`）。

> **多平台可移植**：上面的服务均复用同一份 `src/app.ts` Hono 应用。Cloudflare 入口为 `src/index.ts`（数据库走 D1 绑定 `DB`）；Vercel 入口为 `api/index.ts`；Google Cloud Run 入口为 `cloudrun/server.ts`（Node HTTP 服务监听 `0.0.0.0:$PORT` 并托管 `admin-ui/build/` 静态资源）。Vercel 与 Cloud Run 均通过 `@neondatabase/serverless` 连接 Neon，SQL 自动从 SQLite 译为 PostgreSQL。管理面板「设置 → 部署与数据库」会显示当前部署平台与数据库引擎。

## 支持的 Provider

| Provider | 类型标识 | 认证方式 | 配置复杂度 |
|----------|---------|---------|-----------|
| **OpenAI / 兼容** | `openai` | API Key (Bearer) | 仅需 API Key + 可选 base URL |
| **Google AI Studio** | `google_ai_studio` | API Key | 仅需 API Key |
| **Google Vertex AI** | `vertex_ai` | 服务账号 JWT (RS256) 或 API Key | 支持 JSON 密钥文件导入 |
| **Anthropic** | `anthropic` | API Key | 仅需 API Key |

每种 provider 支持配置多个实例。

## 三套 API 接口

### 1. OpenAI 兼容 (`/v1/*`)

标准 OpenAI Chat Completions API，可直接替换 `api.openai.com`。

```bash
# 模型列表
curl https://your-worker.workers.dev/v1/models \
  -H "Authorization: Bearer sk-your-key"

# 对话 (非流式)
curl https://your-worker.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-2.5-flash","messages":[{"role":"user","content":"Hello!"}]}'

# 对话 (流式 SSE)
curl https://your-worker.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Hello!"}],"stream":true}'
```

**认证**: `Authorization: Bearer <key>`

### 2. Google Gemini 原生 (`/v1beta/*`)

完全兼容 Google Generative Language API，可直接在 Google GenAI SDK 或 Cherry Studio 中使用。

```bash
# 模型列表
curl https://your-worker.workers.dev/v1beta/models \
  -H "x-goog-api-key: sk-your-key"

# 生成内容 (非流式)
curl https://your-worker.workers.dev/v1beta/models/gemini-2.5-flash:generateContent \
  -H "x-goog-api-key: sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello!"}]}]}'

# 生成内容 (流式 SSE, ?alt=sse)
curl "https://your-worker.workers.dev/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse" \
  -H "x-goog-api-key: sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello!"}]}]}'
```

**认证**: `x-goog-api-key: <key>` 或 `?key=<key>` 或 `Authorization: Bearer <key>`

### 3. Anthropic Messages 原生 (`/anthropic/*`)

完全兼容 Anthropic Messages API，可直接使用 Anthropic SDK 或 Cherry Studio。

```bash
# 模型列表
curl https://your-worker.workers.dev/anthropic/v1/models \
  -H "x-api-key: sk-your-key"

# 对话 (非流式)
curl https://your-worker.workers.dev/anthropic/v1/messages \
  -H "x-api-key: sk-your-key" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"gemini-2.5-flash","max_tokens":50,"messages":[{"role":"user","content":"Hello!"}]}'

# 对话 (流式 SSE)
curl https://your-worker.workers.dev/anthropic/v1/messages \
  -H "x-api-key: sk-your-key" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":50,"stream":true,"messages":[{"role":"user","content":"Hello!"}]}'
```

**认证**: `x-api-key: <key>` 或 `Authorization: Bearer <key>`

### 认证方式汇总

| 接口 | 认证方式 |
|------|---------|
| `/v1/*` | `Authorization: Bearer <key>` / `x-api-key: <key>` |
| `/v1beta/*` | `x-goog-api-key: <key>` / `?key=<key>` / `Authorization: Bearer <key>` |
| `/anthropic/*` | `x-api-key: <key>` / `Authorization: Bearer <key>` |

> 支持多个命名密钥，在管理面板 → API 设置中管理。调用记录中会追踪每次调用使用的密钥名称。
>
> **每密钥配额**：可为每个密钥设置调用次数上限（`quota_calls`）和/或 Token 上限（`quota_tokens`），周期为按天（`day`，默认）或按月（`month`）。配额为 `NULL` 表示不限。超限请求返回 `429 insufficient_quota`（带 `Retry-After` 与 `x-should-retry: false`）。用量按**密钥名称**记录在 `key_usage_daily`：同名密钥共享配额与用量，重命名密钥会遗留旧名称的用量记录。

### 参数透传 (Extra Body)

部分下游 API 参数 AI SDK 未原生支持（如 DeepSeek 的 `thinking`），Vega 提供两种透传机制：

#### `/v1/chat/completions` — 自动转发

所有请求体字段（除 `model`、`stream`、`stream_options`）自动转发到下游 API：

```bash
curl https://your-worker.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4-pro",
    "messages": [{"role": "user", "content": "Hello!"}],
    "thinking": {"type": "disabled"},
    "some_future_field": "value"
  }'
```

#### `/v1beta/*` 和 `/anthropic/*` — 显式 `extra_body`

非 OpenAI 格式路由仅透传 `extra_body` 字段：

```bash
curl https://your-worker.workers.dev/anthropic/v1/messages \
  -H "x-api-key: sk-your-key" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4-5",
    "max_tokens": 50,
    "messages": [{"role": "user", "content": "Hello!"}],
    "extra_body": {"thinking": {"type": "disabled"}}
  }'
```

## 环境变量

关键部署变量（命名参考 [Waline 数据库环境变量](https://waline.js.org/guide/database.html)，详见[部署](#部署)与 [DEPLOYMENT.md](./DEPLOYMENT.md)）：

| 变量 | 用途 | 平台 |
|------|------|------|
| `ENCRYPTION_KEY` | AES-256-GCM 密钥（`openssl rand -hex 32`），**跨平台共用数据库时必须一致** | 必填（所有平台） |
| `DATABASE` | 引擎选择器（Waline 风格）：`postgres`/`neon`/`pg` → Neon，`d1`/`sqlite` → D1 | 可选 |
| `PGURL` | Postgres/Neon 连接串（格式 `postgresql://user:pass@host/db?sslmode=require`）；`DATABASE_URL`/`POSTGRES_URL` 亦可用 | **Vercel / Cloud Run 必填之一** |
| `DATABASE_PROVIDER` | `neon` / `d1`（`DATABASE` 的别名） | 可选 |
| `DEPLOYMENT_PLATFORM` | `vercel` / `cloudflare` / `cloudrun` 显式指定部署平台 | 可选 |
| `OPENAI_API_KEY` | 兜底客户端 API Key | 可选 |
| `VEGA_GOOGLE_TOOL_MODE` | Google/Vertex 工具调用路由（见下） | 可选 |

> Vercel / Cloud Run 也可使用 libpq 拆分变量 `PGHOST` / `PGDATABASE` / `PGUSER` / `PGPASSWORD` / `PGPORT` 连接 Neon（Waline 支持两种方式）。

以下为可选的运行时环境变量，均通过 `wrangler.jsonc` 的 `vars`、Cloudflare 控制台（Worker → Settings → Variables）、Vercel 控制台（Project → Settings → Environment Variables）、Google Cloud Run（环境变量 / Secret Manager）或本地 `.dev.vars` 设置。

### `VEGA_GOOGLE_TOOL_MODE` — Google/Vertex 工具调用路由

控制 **Google/Vertex 模型在「回放历史 tool 调用」时的请求路径**，用于在「Gemini 工具调用正确性」与「Cloudflare 免费版 CPU 限额」之间权衡。

| 取值 | 说明 | CPU 消耗 |
|------|------|----------|
| `ai-sdk`（默认） | tool 调用回放走 AI SDK 原生路径，自动注入 Gemini 3 的 `skip_thought_signature_validator` 哨兵，**Gemini 3 工具调用可用** | 较高 |
| `direct` | 走轻量 OpenAI 兼容直连 + 剔除 reasoning，**CPU 最低**；`Gemini 2.5` 工具调用正常，但 **Gemini 3 会被 400 拒掉** | 低 |

**背景**：Gemini 3（及部分开启思考的 Gemini 模型）要求每个回放的 `functionCall` 都带 `thought_signature`，否则返回 `Function call is missing a thought_signature`。这个签名只能在原生请求里由 AI SDK 注入，OpenAI 兼容直连做不到。而 AI SDK 原生路径会多耗一些 CPU（要对原生流做结构化解析），对免费版的 10ms CPU 限额可能有压力。

**建议**：

- 使用 **Gemini 2.5 Flash** 等模型 + 追求更低 CPU → 设为 `direct`。
- 使用 **Gemini 3** 且必须用工具 → 保持默认（`ai-sdk`），并适当调小思考预算 / `max_tokens` 来压 CPU。

**设置示例（`wrangler.jsonc`）**：

```jsonc
"vars": {
  "VEGA_GOOGLE_TOOL_MODE": "direct"
}
```

**本地开发（`.dev.vars`）**：

```txt
VEGA_GOOGLE_TOOL_MODE=direct
```

> 该变量只影响 tool 调用回放请求；普通（非 tool）的 Google 对话始终走轻量直连，不额外增加 CPU。

## 客户端 SDK 示例

### OpenAI SDK (Python / JavaScript)

```python
from openai import OpenAI

client = OpenAI(
    api_key="sk-your-client-api-key",
    base_url="https://your-worker.workers.dev/v1",
)
response = client.chat.completions.create(
    model="gemini-2.5-flash",
    messages=[{"role": "user", "content": "Hello!"}],
)
```

### Google GenAI SDK (Python)

```python
from google import genai

client = genai.Client(
    api_key="sk-your-key",
    http_options={"base_url": "https://your-worker.workers.dev/v1beta"},
)
response = client.models.generate_content(
    model="gemini-2.5-flash",
    contents="Hello!",
)
```

### Anthropic SDK (Python)

```python
import anthropic

client = anthropic.Anthropic(
    api_key="sk-your-key",
    base_url="https://your-worker.workers.dev/anthropic",
)
response = client.messages.create(
    model="gemini-2.5-flash",
    max_tokens=50,
    messages=[{"role": "user", "content": "Hello!"}],
)
```

## API 路由参考

### 完整路由表

| 路由 | 方法 | 格式 | 说明 |
|------|------|------|------|
| `/health` | GET | JSON | 健康检查 |
| `/v1/models` | GET | OpenAI | 模型列表 |
| `/v1/models/:id` | GET | OpenAI | 单模型 |
| `/v1/chat/completions` | POST | OpenAI | 对话补全 (流式/非流式) |
| `/v1beta/models` | GET | Gemini | 模型列表 |
| `/v1beta/models/:id` | GET | Gemini | 单模型 |
| `/v1beta/models/:id:generateContent` | POST | Gemini | 内容生成 (非流式) |
| `/v1beta/models/:id:streamGenerateContent` | POST | Gemini | 内容生成 (流式, SSE/NDJSON) |
| `/anthropic/v1/models` | GET | OpenAI | 模型列表 |
| `/anthropic/v1/messages` | POST | Anthropic | Messages API (流式/非流式) |

### 管理 API

| 路由 | 方法 | 认证 | 说明 |
|------|------|------|------|
| `/admin/auth` | POST | 限流 | 登录获取 token |
| `/admin/setup` | POST | 无 | 首次设置密码 |
| `/admin/check` | GET | Bearer | 验证 token |
| `/admin/providers` | GET/POST | Bearer | 列出/添加提供商 |
| `/admin/providers/{id}` | GET/PUT/DELETE | Bearer | 单个提供商操作 |
| `/admin/api-keys` | GET/POST | Bearer | 列出/创建客户端密钥（可设置每密钥配额：`quota_calls` / `quota_tokens` / `quota_period`） |
| `/admin/api-keys/{id}` | PUT/DELETE | Bearer | 重命名/修改配额/删除密钥 |
| `/admin/api-keys/legacy` | DELETE | Bearer | 删除旧版密钥 |
| `/admin/api-keys/legacy/migrate` | POST | Bearer | 旧版密钥迁移为命名密钥 |
| `/admin/settings` | GET/PUT | Bearer | 获取/更新设置 (故障转移、熔断器、调用记录保留上限等) |
| `/admin/change-password` | POST | Bearer | 修改管理密码 |
| `/admin/usage` | GET | Bearer | 用量统计 |
| `/admin/usage/report` | GET | Bearer | 用量报表（`?hours=` + `?tz=`，≤24 小时返回按小时序列、更长按**查看者本地时区**的日期切分序列，含按模型/按密钥聚合，供 ECharts 渲染；`tz` 为东偏移分钟数，默认 0=UTC；旧 `?days=` 仍按天） |
| `/admin/logs` | GET | Bearer | 调用记录 |
| `/admin/logs` | DELETE | Bearer | 一键清空全部调用记录 |

## 管理面板页面

| 页面 | 路由 | 功能 |
|------|------|------|
| **概览** | `/dashboard` | 统计卡片（总调用/Token 来自用量报表）+ 数据范围切换 + 用量报表图表（按日趋势折线、按模型条形、按密钥条形，ECharts 渲染）+ 导出 CSV + 提供商状态列表 |
| **模型调试** | `/dashboard/playground` | 内置对话调试（Markdown + KaTeX 渲染、工具调用、流式/非流式） |
| **路由拓扑** | `/dashboard/routes` | 各 API 接口的调用量/成功率/耗时统计图，故障转移状态 |
| **调用记录** | `/dashboard/logs` | 调用记录表格，可配置栏位，支持搜索和筛选，单击查看详情（含缓存命中、密钥追踪），一键清空记录 |
| **API 设置** | `/dashboard/api-settings` | API 调用地址一键复制 + 多密钥管理（创建/命名/重命名/删除 + 每密钥配额：调用次数/Token/周期）+ 提供商 CRUD |
| **设置** | `/dashboard/settings` | 故障转移开关 + 熔断器配置 + 调用记录保留上限 + 栏位配置 + 修改管理密码 + 部署与数据库信息 |

### 调用记录新增功能

- **密钥追踪** — 每条记录显示调用所使用的密钥名称
- **缓存追踪** — 自动记录上游 API 缓存的命中/未命中 token 数
- **栏位配置** — 在设置页面自定义显示哪些列
- **详情弹窗** — 单击记录查看完整信息（Token 明细、缓存统计、错误信息、Request ID）
- **保留上限** — 在设置页配置调用记录最多保留多少条（默认 10000，100–1,000,000 可调），修改后立即生效
- **一键清空** — 调用记录页一键删除全部记录（仅清空明细，不影响用量统计）

## 部署

> 同一套代码可部署到三个平台，互不影响：
>
> | 平台 | 运行环境 | 数据库 | 入口 |
> |------|----------|--------|------|
> | **Cloudflare Workers** | Worker (`wrangler`) | **D1** (`binding: DB`) | `src/index.ts` |
> | **Vercel** | Node Serverless (`@vercel/node` runtime) | **Neon** (PostgreSQL) | `api/index.ts` |
> | **Google Cloud Run** | Node 容器 (`Dockerfile`) | **Neon** (PostgreSQL) | `cloudrun/server.ts` |
>
> - 数据库引擎自动选择：设置了 `PGURL` / `DATABASE_URL` / `POSTGRES_URL`（或 libpq `PG*`）→ **Neon**，否则 → **D1**；也可用 `DATABASE`（或 `DATABASE_PROVIDER`）显式指定（`postgres`/`neon`/`pg` → Neon，`d1`/`sqlite` → D1）。命名参考 [Waline 数据库规范](https://waline.js.org/guide/database.html)。
> - 部署平台自动识别（Cloud Run 自动检测 `K_SERVICE`，Vercel 自动检测 `VERCEL`，也可用 `DEPLOYMENT_PLATFORM=vercel|cloudflare|cloudrun` 覆盖）。
> - 管理面板「设置 → 部署与数据库」会显示当前部署平台与数据库（含 Neon 主机名）。
> - 详细说明见 [DEPLOYMENT.md](./DEPLOYMENT.md)。

### 前提条件

- [Cloudflare 账号](https://dash.cloudflare.com/)（含 D1 权限，部署到 Cloudflare 时需要）
- [Vercel 账号](https://vercel.com/)（部署到 Vercel 时需要）
- [Google Cloud 账号](https://console.cloud.google.com/) + [Neon 账号](https://neon.tech/)（部署到 Cloud Run 时需要，启用 Cloud Run / Cloud Build / Artifact Registry API）
- [Node.js](https://nodejs.org/) 20+（Wrangler 4 / Vercel / Cloud Run 容器使用 Node 22）

### 部署到 Cloudflare Workers（D1）

#### 自动化部署 (GitHub Actions)

1. Fork 或克隆本仓库到 GitHub
2. 在 Cloudflare Dashboard 创建 D1 数据库
3. 在仓库 Settings → Secrets and variables → Actions 中添加：
   - **Secrets**:
     - `CLOUDFLARE_API_TOKEN` — 从 [API Tokens](https://dash.cloudflare.com/profile/api-tokens) 用 "Edit Cloudflare Workers" 模板创建
     - `CLOUDFLARE_ACCOUNT_ID` — 从 Cloudflare Dashboard 首页右侧复制
   - **Variables**:
     - `D1_DATABASE_NAME` — 你的 D1 数据库名称（默认 `vega-api-db`）
4. 推送代码到 `master` 分支即可自动部署

Workflow 文件：`.github/workflows/deploy.yml`

#### 手动部署（不需要 GitHub Actions）

> 部署不依赖 CI：本地装好依赖、配好认证后，`npm run deploy` 一条命令即可发布。GitHub Actions（`.github/workflows/deploy.yml`）只是可选的自动化通道。

##### 1. 克隆并安装

```bash
git clone <repo-url> && cd vega-api
pnpm install   # 或 npm install（仓库为 npm + pnpm 双 workspace）
```

##### 2. 配置 wrangler 认证

二选一：
- `npx wrangler login`（浏览器 OAuth，推荐）
- 或设置环境变量 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`

##### 3. 创建 D1 数据库（仅首次）

```bash
npx wrangler d1 create vega-api-db
```

将输出的 `database_id` 填入 `wrangler.jsonc` 中的 `d1_databases.database_id`（本仓库已预填）。

> **Schema 会自动初始化**：Worker 冷启动时 `initSchema` 会自动建表/建索引/补缺失列（D1 用 `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info()` 检查后 ALTER），**无需手动跑迁移**。`npm run db:migrate -- --remote` 仅作为手动兜底。

##### 4. 生成并设置加密密钥（首次）

```bash
openssl rand -hex 32
npx wrangler secret put ENCRYPTION_KEY   # 粘贴上面生成的 64 位十六进制
```

##### 5. 构建前端并部署

```bash
npm run deploy
```

##### 6. 初始化配置

浏览器访问 `https://your-worker.workers.dev/`：
1. 首次访问输入管理密码（≥6 位）
2. API 设置页 → 添加提供商
3. API 设置页 → 新建密钥 → 输入名称 → 生成/设置

> 在 Cloudflare 上**不要**设置 `DATABASE_URL`，保持默认即用 D1（这样管理面板会显示 `Cloudflare Workers` / `Cloudflare D1`）。

### 部署到 Vercel（Neon）

参考 [Waline 的 Vercel 部署](https://waline.js.org/guide/deploy/vercel.html) 思路：在 Vercel 上运行单个 Node Serverless 函数，数据库使用 Vercel 集成的 **Neon**。

1. **导入项目**：把仓库推送到 GitHub，在 Vercel → Add New → Project 导入。仓库根目录的 `vercel.json` 已内置 `"framework": null`，会**强制使用 *Other* 预设**（Vercel 不会把它误认为 SvelteKit 项目），一般无需手动设置；若导入时仍被识别成 SvelteKit（`No entrypoint found in output directory`），在 *Project → Settings → General → Framework Preset* 手动改为 *Other* 即可。选 Other 后，Vercel 会把 `public/` 作为静态资源、`api/index.ts` 作为函数，`vercel.json` 自动完成构建与路由。
2. **配置环境变量**：在 *Vercel → Project → Settings → Environment Variables* 添加（命名参考 Waline 数据库规范）：
   - 引擎选择：`DATABASE=postgres`（`neon`/`pg` 亦可）。
   - 连接串（三选一）：
     - `PGURL` — **Neon** Postgres 连接串（Waline 风格）。
     - `DATABASE_URL` / `POSTGRES_URL` — 别名（Vercel Neon Integration 通常会注入 `DATABASE_URL`）。
     - libpq 拆分：`PGHOST` / `PGDATABASE` / `PGUSER` / `PGPASSWORD` / `PGPORT`。
   - `ENCRYPTION_KEY` — **必填**，与 Cloudflare 使用**同一个** 64 位 hex 密钥（这样才能正确解密已有的 Provider 凭据）。
   - 可选：`OPENAI_API_KEY`、`VEGA_GOOGLE_TOOL_MODE`、`DEPLOYMENT_PLATFORM`。
3. **Deploy**。`vercel.json` 会：
   - 用 `pnpm --filter vega-api-admin run build` 构建管理面板（pnpm 能正确解析 workspace 的 `vite`；仓库里给 Cloudflare 用的 `npm` 版 `build:ui` 脚本保持不变），并把 `admin-ui/build` 拷到 Vercel 的 `public/` 目录作为静态资源输出；
   - 将 `api/index.ts` 部署为单个 **Node** Serverless 函数（Vercel 自动识别 `@vercel/node` 运行时，无需在 `vercel.json` 里手动固定 `functions.runtime`）；
   - 把 API 路径（`/v1/*`、`/v1beta/*`、`/anthropic/*`、`/admin/*`、`/health`）重写到该函数，其余请求回退到 `index.html`（SPA）。
   - **函数时长已内置**：`vercel.json` 的 `functions."api/index.ts".maxDuration` 设为 **60 秒**（Hobby 套餐上限，任意套餐均合法），长流式 SSE 响应不会被默认 10s 超时掐断；Pro/Enterprise 如需更长可在 `vercel.json` 中调大（Pro 默认支持 300s+，Fluid compute 最高 30 分钟，超出套餐上限会导致构建失败）。

部署后：
- 管理面板：`https://<你的域名>/`，首次访问设置管理员密码。
- 健康检查：`https://<你的域名>/health`。
- 首次冷启动会自动创建/补齐表结构（Neon 用 Postgres `IF NOT EXISTS`;D1 用 `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info()` 检查后再 ALTER 补列），**双平台均无需手动迁移**。
- 管理面板「设置 → 部署与数据库」显示 `Vercel Serverless (Node)` / `Neon Postgres` + Neon 主机名。

> 同一仓库可同时保持多套部署：Cloudflare 用 `src/index.ts`（D1），Vercel 用 `api/index.ts`（Neon），Google Cloud Run 用 `cloudrun/server.ts`（Neon），互不影响。

### 部署到 Google Cloud Run（Cloud Build + Neon）

`cloudrun/server.ts` 将同一份 Hono 应用以标准 Node HTTP 服务运行（监听 `0.0.0.0:$PORT`，默认 `8080`），同时托管 `admin-ui/build/` 静态管理面板，并通过 `api/neon.ts` 连接免费套餐即可使用的 **Neon Postgres**。

#### 方式一：命令行一键源码部署（自动调用 Cloud Build）

```bash
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

gcloud run deploy vega-api \
  --source . \
  --region asia-east1 \
  --allow-unauthenticated \
  --timeout 300 \
  --set-env-vars "DATABASE=postgres,PGURL=postgresql://user:pass@ep-xxx.aws.neon.tech/neondb?sslmode=require,ENCRYPTION_KEY=你的64位hex密钥"
```

> **注意**：
> - `PGURL` 必须是纯 `postgresql://...`（或 `postgres://...`）连接串，不要包含 `psql` 命令前缀、引号或多余换行。
> - 生产环境建议将 `PGURL` 和 `ENCRYPTION_KEY` 存入 **Secret Manager** 后通过 `--set-secrets` 注入。

#### 方式二：Cloud Build 持续部署 / `cloudbuild.yaml`

1. 若在 Cloud Run 控制台向导绑定 GitHub 仓库持续部署，**注意本仓库默认分支是 `master`**，请将触发器分支模式设为 **`^master$`**（而非控制台默认的 `^main$`）。
2. 若使用仓库内置的 `cloudbuild.yaml`：
   - 提前创建 Artifact Registry Docker 仓库并授予 Cloud Build 服务账号 `roles/run.builder`（或 `roles/run.admin` + `roles/iam.serviceAccountUser`）与 `roles/artifactregistry.writer`：
     ```bash
     gcloud artifacts repositories create vega-api --repository-format=docker --location=asia-east1
     ```
   - 在 Cloud Run 服务中配置好 `PGURL` 与 `ENCRYPTION_KEY`（环境变量或 Secret Manager），后续每次触发 `cloudbuild.yaml` 会自动构建镜像、推送至 Artifact Registry 并更新 Cloud Run 服务（同时保留已有环境变量配置）。

部署后：
- 管理面板：`https://<你的-run-app-域名>/`，健康检查：`https://<你的-run-app-域名>/health`。
- 管理面板「设置 → 部署与数据库」显示 `Google Cloud Run (Node)` / `Neon Postgres` + Neon 主机名。

## 安全设计

| 特性 | 实现 |
|------|------|
| **API Key 存储** | AES-256-GCM 加密，密钥存储于 Worker Secret |
| **密钥查找** | SHA-256 哈希快速匹配，避免全量解密 |
| **管理面板认证** | SHA-256 密码哈希 → Bearer token |
| **暴力破解防护** | 数据库限流（D1/Neon 通用）：5 次失败 → 15 分钟封禁（5 分钟滑动窗口） |
| **客户端访问控制** | 支持 Bearer / x-api-key / x-goog-api-key / ?key= 多认证方式 |
| **密钥保护** | 编辑时不回填敏感字段 |
| **传输安全** | Cloudflare 自动 TLS |

## D1 数据结构

```
vega-api-db
├── config         — key-value 配置（密码、版本号、故障转移等设置）
├── providers      — AI 提供商配置（敏感字段 AES-GCM 加密，支持 4 种类型）
├── api_keys       — 客户端 API 密钥（名称、SHA-256 哈希、加密存储、使用时间、配额：quota_calls / quota_tokens / quota_period）
├── key_usage_daily— 每密钥每日用量（key_name + date 唯一，calls / prompt_tokens / completion_tokens），驱动配额检查与用量报表的按密钥分组
├── usage_daily    — 每日聚合用量（date, provider_id, model 三维度；UTC 日期）
├── usage_hourly   — 每小时聚合总量（bucket = UTC 小时键，calls / prompt_tokens / completion_tokens），供用量报表按查看者本地时区切分日期；仅保留 35 天（≤840 行），随调用自动清理
├── call_logs      — 详细调用记录（模型、Token、耗时、缓存命中、密钥追踪，保留上限可在设置页配置，默认 10000 条）
└── rate_limits    — 登录限流数据
```

> 部署到 **Vercel / Cloud Run（Neon）** 时使用**相同的数据结构**，但底层是 PostgreSQL（`id` 用 `SERIAL` 等价于 D1 的 `AUTOINCREMENT`）。**所有平台都会在首次冷启动时自动建表并补齐缺失的列**：Neon 用 `IF NOT EXISTS`，D1 用 `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info()` 检查后再 ALTER，均无需手动迁移。

## 开发

```bash
npm install 或 pnpm install   # 安装所有依赖（npm 与 pnpm 双 workspace，任选其一）
npm run dev                  # Worker 开发服务器
npm run dev:ui               # 前端开发服务器
npm test                     # 运行测试
npm run build:ui             # 构建前端
npm run build:cloudrun       # 打包 Cloud Run Node 服务入口 (dist/server.mjs)
npm run start:cloudrun       # 本地启动 Cloud Run Node 服务
npm run db:migrate:local     # 本地数据库迁移
npm run deploy               # 构建 + 部署到 Cloudflare
```

### 项目结构

```
├── .github/workflows/         # GitHub Actions 自动部署 (Cloudflare)
│   └── deploy.yml
├── package.json              # root (npm workspaces: ["admin-ui"])
├── pnpm-workspace.yaml       # pnpm workspace（与 npm workspaces 并存）
├── wrangler.jsonc            # Cloudflare 配置 (D1 + Assets + run_worker_first)
├── vercel.json               # Vercel 配置 (framework:null + maxDuration + 单函数 + SPA 重写)
├── Dockerfile                # Cloud Run 多阶段容器构建 (pnpm + admin-ui + dist/server.mjs)
├── .dockerignore             # Docker 构建忽略规则
├── cloudbuild.yaml           # Google Cloud Build CI/CD 配置 (Artifact Registry + Cloud Run)
├── DEPLOYMENT.md             # 多平台部署指南 (Cloudflare / Vercel / Cloud Run)
├── .env.example              # 环境变量参考 (Cloudflare + Neon)
├── migrations/               # D1 数据库迁移 (0001–0009)
│   ├── 0001_init.sql         # 核心表 (config / providers / usage_daily)
│   ├── 0002_call_logs.sql    # 调用记录表
│   ├── 0003_duration.sql     # + duration_ms
│   ├── 0004_rate_limits_banned_until.sql
│   ├── 0005_call_logs_enhance.sql  # + request_id / is_stream / extra
│   ├── 0006_provider_types.sql     # providers.type 增加 'anthropic'
│   ├── 0007_api_keys.sql     # 多密钥表
│   ├── 0008_call_logs_enhance.sql  # 缓存追踪 + 密钥名
│   ├── 0009_api_key_quota.sql      # api_keys 配额列 + key_usage_daily 表
│   └── 0010_usage_hourly.sql       # usage_hourly 小时聚合表（本地时区日期切分）
├── api/                      # Vercel 入口 + Neon 适配器 (Cloud Run 复用其桥接与 Neon 客户端)
│   ├── index.ts              # Vercel 函数 (process.env → env → app.fetch, 双桥接)
│   └── neon.ts               # D1 兼容客户端 (SQL SQLite→Postgres 翻译)
├── cloudrun/                 # Google Cloud Run Node 入口与打包脚本
│   ├── server.ts             # Node HTTP 服务 (0.0.0.0:$PORT + 静态面板托管 + SPA 回退)
│   └── build.mjs             # esbuild 打包脚本 (兼容 npm / 严格 pnpm 环境)
├── src/                       # 共享后端源码 (TypeScript, 多平台)
│   ├── index.ts              # Cloudflare 入口: prepareRuntime + app.fetch
│   ├── app.ts                # 共享 Hono 应用 (双平台复用, 路由挂载)
│   ├── runtime.ts            # 平台/数据库自动检测 (env var)
│   ├── request-util.ts       # 跨平台请求工具 (客户端 IP 等)
│   ├── ai-providers.ts       # AI SDK Provider 工厂 + Vertex JWT 管理
│   ├── router.ts             # 模型路由: 缓存, Provider 查找, 模型聚合, 故障转移
│   ├── types.ts              # 共享类型定义 (DBClient / Env / Provider)
│   ├── db.ts                 # schema 初始化 (D1 SQLite / Neon Postgres 分支)
│   ├── config.ts             # 配置 CRUD + 多密钥管理 + 故障转移/熔断/保留上限
│   ├── crypto.ts             # AES-GCM + SHA-256 + 密钥哈希
│   ├── rate-limit.ts         # 登录限流
│   ├── usage.ts              # 用量追踪 + 调用记录 + 缓存提取
│   ├── circuit-breaker.ts    # 熔断器 (内存态 + D1 配置)
│   ├── google-tool-mode.ts   # VEGA_GOOGLE_TOOL_MODE 决策
│   ├── upstream-errors.ts    # 上游错误归一化
│   ├── middleware/
│   │   └── auth.ts           # 客户端认证中间件 (多密钥匹配) + 管理端认证
│   ├── routes/
│   │   ├── admin/
│   │   │   ├── auth.ts       # 登录/setup/check/改密
│   │   │   ├── providers.ts  # Provider CRUD
│   │   │   ├── client-key.ts # 多密钥 CRUD + 配额 + legacy 迁移
│   │   │   ├── usage.ts      # 用量/调用记录/设置 + /usage/report 用量报表接口
│   │   │   ├── playground.ts # 模型调试 (AI SDK)
│   │   │   └── routes.ts     # 路由拓扑统计
│   │   ├── v1/
│   │   │   ├── models.ts     # OpenAI 模型列表
│   │   │   └── chat.ts       # OpenAI 对话 (直连 + AI SDK 双路径)
│   │   ├── v1beta/
│   │   │   ├── models.ts
│   │   │   └── chat.ts       # Gemini 对话 (generateContent / stream)
│   │   └── anthropic/
│   │       └── messages.ts   # Anthropic Messages API (AI SDK)
│   └── providers/            # (legacy) 仅供 fetchModelList()
│       ├── vertex.ts
│       ├── ai-studio.ts
│       └── openai.ts
├── test/
│   └── index.spec.js         # cloudflare:test 集成测试
└── admin-ui/                 # SvelteKit 管理面板 (静态构建)
    ├── package.json
    └── src/
        ├── app.css           # Code Dark 设计 Token (@theme)
        ├── lib/
        │   ├── api.ts        # /admin/* API 客户端
        │   ├── Sidebar.svelte / sidebar-state.ts
        │   ├── ApiKeyList.svelte
        │   ├── ProviderCard.svelte / ProviderForm.svelte
        │   ├── CallLogTable.svelte / LogDetailModal.svelte
        │   ├── route-topology.ts / route-stats.ts   # 路由拓扑图表
        │   ├── EChart.svelte / chart-theme.ts       # Apache ECharts 封装 (按需引入 + Code Dark 主题)
        │   ├── Markdown.svelte / Spinner.svelte / Modal.svelte / Toast.svelte
        │   └── ...
        └── routes/
            ├── +layout.svelte
            ├── +page.svelte          # 登录
            └── dashboard/
                ├── +page.svelte      # 概览
                ├── playground/+page.svelte   # 模型调试
                ├── routes/+page.svelte       # 路由拓扑
                ├── logs/+page.svelte         # 调用记录
                ├── api-settings/+page.svelte # API 设置
                └── settings/+page.svelte     # 设置
```

## 设计系统 — Code Dark

管理面板使用 Code Dark 主题（OLED 暗色）：

| 层级 | 值 | 用途 |
|------|-----|------|
| 背景 | `#0F172A` | 页面底色 |
| 表面 | `#1B2336` / `#1E293B` | 卡片、输入框 |
| 主文字 | `#F8FAFC` | 标题、正文 |
| 次要文字 | `#CBD5E1` / `#64748B` | 描述、提示 |
| Accent 绿 | `#22C55E` | 状态指示、成功 |
| CTA 蓝 | `#3B82F6` | 按钮、链接 |
| 危险红 | `#EF4444` | 删除、错误 |
| 警告黄 | `#F59E0B` | 禁用警告 |

| 字体 | 用途 |
|------|------|
| **JetBrains Mono** | 标题、代码、ID |
| **IBM Plex Sans** | 正文、标签、UI |

## 许可

MIT License
