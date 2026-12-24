# magpie-cfo

适用于 [Magpie](https://usemagpie.ai)（及 OpenCode 1.x / 2.x）的 **CodeFree (`codefree-o` / SRDCloud)** Provider 插件。

## 特性

- **零构建直接从 GitHub 安装**：纯可擦除 TypeScript（无运行时依赖、无 `dist/`），直接兼容 Magpie（Bun）和 Node 24。
- **双版本兼容**：同时提供 OpenCode 1.x / Magpie 入口（`opencode.mjs`）和 OpenCode 2.x 入口（`opencode2.mjs`）。
- **Docker 网关友好的手动 OAuth 登录**：不自动打开浏览器、不监听本地回调端口；生成授权链接后在任意浏览器完成登录，粘贴 `code` 或完整跳转 URL 即可。
- **严格请求头白名单与 HMAC-SHA256 签名**：每次请求从全新的 `new Headers()` 构造，彻底丢弃客户端额外请求头（`Authorization`、原始 `User-Agent`、`x-stainless-*`、`anthropic-*`、`x-magpie-*`、`Cookie` 等），避免暴露异常客户端特征。
- **高性能透传与思考强度自动修正**：单遍顶层扫描提取 `model`、`stream` 与思考字段标记（无思考字段的旧模型走零解析原样透传）；向 Magpie 上报准确的 `capabilities.reasoning` 与 `variants`，将请求翻译为上游 `chat_template_kwargs` 并自动修正不支持的思考强度；同时支持流式（SSE 零解析直通）与非流式 OpenAI Chat Completions 请求。
- **自动模型发现与凭据续期**：支持拉取模型列表、提前 60s 自动刷新、跨进程加锁的 401 单次重试；刷新返回 400/401 时通过 `X-Magpie-Sign-In: expired` 通知 Magpie 标记账号过期。
- **UI 可配置选项**：可在 Magpie 的 Provider 设置面板中按需调整 `clientVersion`（默认 `1.13.0`）和 `userAgent`（默认模拟官方 `CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14`，显式留空则使用 Bun 原生默认值）。

## 在 Magpie 中安装

在 Magpie 的插件管理页面或 CLI 中通过 GitHub 仓库地址直接安装（无需手动编译）：

```bash
magpie plugin add github:<owner>/magpie-cfo
```

安装完成后，Provider ID 为 `codefree`，显示名称为 `CodeFree`。

## 登录认证（兼容 Docker / 远程网关）

1. 在 Magpie 中选择 **CodeFree** → **CodeFree OAuth 登录（手动粘贴授权码）**。
2. 复制页面显示的授权 URL，在任意能访问 `https://www.srdcloud.cn` 的浏览器中打开并完成登录。
3. 登录完成后浏览器会跳转到 `http://127.0.0.1:<端口>/oauth2callback?...&code=...`（**页面显示无法访问属于正常现象**）。
4. 复制地址栏中的 **完整跳转 URL** 或其中的 **`code` 参数值**，粘贴回 Magpie 输入框完成授权。

> 服务端会校验 `state` 中的回调 URL 格式，插件已按协议自动生成合法的 Base64 编码 `state`，无需在网关容器内开放任何回调端口。

## 客户端参数配置

在 Magpie 的 **CodeFree** Provider 编辑页面中可以看到 **CodeFree 客户端设置** 面板，仅暴露以下两项配置（其余协议常量固定内置）：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `clientVersion` | `1.13.0` | 用于 Chat 请求头 `clientVersion` 以及模型列表接口路径 `/versions/<clientVersion>` |
| `userAgent` | `CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14` | 默认模拟官方 CodeFree-O 1.13.0 UA；显式留空时不设置 `User-Agent`，由 Bun 使用原生默认值；客户端原始 UA 始终丢弃 |

保存后 Magpie 会写入配置并自动重启插件宿主使其生效。

## OpenAI 兼容接口说明

- **模型列表与思考强度**：自动通过 `provider.models` 获取上游模型列表（多模态模型自动开启 `image` / `attachment` 能力，保留 `reasoning_content` interleaved 字段）。带 `thinking` 元数据的模型会上报 `capabilities.reasoning: true` 与 `variants`（`switchable: true` 时含 `"none"`；纯开关无档位模型上报 `none` + `high`）；不含 `thinking` 的 `LEGACY` 模型上报 `capabilities.reasoning: false`、`variants: {}`。
- **Chat Completions**：按上游真实协议将思考参数最小化翻译为 `chat_template_kwargs`（保留无关自定义键），不支持的思考强度按就近档位向上取整（非法值回退最高支持档），未指定强度且默认开启思考时采用最高支持档；`switchable: false` 模型收到显式关闭请求时本地返回 HTTP 400。完整流程图与规则见 [docs/protocol.md](docs/protocol.md)。顶层 `stream: true` 时使用 `Accept: text/event-stream` 并直接流式返回 SSE。
- **会话粘性**：通过 Magpie 的 `chat.headers` hook 将 `sessionID` 映射为上游 `sessionId` 请求头（无会话时不发送）。
- **Embeddings**：支持 `/embeddings` / `/v1/embeddings` 路径重写与签名转发。

## 本地开发与测试

需要 Node.js `>= 24.0.0` 和 `pnpm`。

```bash
pnpm install              # 安装开发依赖
pnpm run lint             # Biome 代码检查
pnpm run typecheck        # TypeScript 类型检查
pnpm test                 # 运行全部 8 组离线单元测试与契约测试
pnpm run check:plugin     # 校验 package.json、UI CSP 与 v1/v2 入口规范
pnpm run check            # 一键运行以上全部检查
pnpm run smoke:live       # 连接 www.srdcloud.cn 执行真实冒烟测试（默认凭据仅存内存；可传 --auth-file <仓库外路径> 复用）
```

## 文档

面向开发者的协议与架构说明请参考：

- [AGENTS.md](AGENTS.md)
- [docs/protocol.md](docs/protocol.md)
- [docs/auth.md](docs/auth.md)
- [docs/magpie-integration.md](docs/magpie-integration.md)

## 许可

[MIT](LICENSE)
