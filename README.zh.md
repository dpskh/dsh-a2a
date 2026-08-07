# @dpskh/a2a —— DeepSeek Harness 的 Agent2Agent 互操作

[English](README.md) | 中文

一个包、一个入口插件。挂载 `@dpskh/a2a` 即获得完整的 A2A 能力：标准 [Agent2Agent 协议](https://agent2agent.info)词汇（规范 1.0.0，JSON-RPC 绑定）——类型化的 wire 形状、边界校验编解码器、peer 与客户端传输注册表、HTTP 传输、可选的入站服务器（把 A2A 任务桥接到主 agent 会话）、模型面 `a2a_*` 工具族，以及带 join code 的 `/a2a` 命令面。它补充 MCP（agent 到工具）用于 agent 到 agent 的协作，是 harness workspace 之间的标准互操作方言；DSH 私有 `subagent-dsh-sdk` 路径仍是深度控制方言。

## 配置

```yaml
- id: a2a
  name: '@dpskh/a2a'
  config:
    peers:                    # model-facing tools' remote agents
      - name: backend
        cardUrl: http://127.0.0.1:4102/.well-known/agent-card.json
        # credentialRef: A2A_PEER_BACKEND_TOKEN
    pollIntervalMs: 1000      # a2a_wait polling
    waitTimeoutMs: 120000     # a2a_wait default timeout
    server:                   # optional inbound server
      agentId: main
      host: 127.0.0.1
      port: 4123
      apiKey: secret          # omit for an open endpoint
    timeoutMs: 30000          # HTTP client per-request timeout
```

入口插件经 `ctx.plugin` 组合子插件：两个 seam 服务、HTTP 客户端传输、工具族（与 `/a2a` 命令），以及配置 `server` 时的入站服务器。每个子插件声明自己的 `inject`，cordis 按依赖顺序激活并拥有它们的 disposer。

## Seam

- `ctx.a2aPeers` —— 远程 agent peer 注册表：`registerPeer(peer)`（重复 id 以 `A2A_DUPLICATE_PEER` 拒绝）、`list()` / `get(id)`，以及用于手动断开的 `unregisterPeer(id)`。生命周期事件：每次注册提交后触发 `a2a/peer-added`，销毁时触发 `a2a/peer-removed`。`a2a-invariant` companion 断言事件流与注册表契约保持一致。
- `ctx.a2aClients` —— 客户端传输注册表：`registerClientProvider(provider)`，`request`/`stream` 按 peer 解析 provider。peer 的 `transport` 字段钉定 provider（`a2a-http` 或 `a2a-local`）；省略的 peer 保持传统自动选择。

## Wire 词汇与编解码器

类型与规范 §5.5 强制的 camelCase JSON 序列化一一对应；枚举使用大写 proto 名（`TASK_STATE_*`、`ROLE_USER`/`ROLE_AGENT`）。编解码器在 wire 边界校验：`parseAgentCard`、`parseTask`、`parseMessage`、`parsePart`、`parseArtifact`、`parseSendMessageRequest`/`parseSendMessageResponse`、`parseGetTaskRequest`、`parseCancelTaskRequest`、`parseSubscribeToTaskRequest`、推送通知配置解析器，以及 `parseJsonRpcMessage`，外加 `serializeJsonRpcRequest`/`serializeJsonRpcSuccess`/`serializeJsonRpcError` 与 `a2aErrorNameForCode`。未知字段为前向兼容而忽略；畸形输入抛出带形状族错误码与点分路径的 `A2aError`。

`DSH_EXTENSION_URI` 标识 DSH 扩展命名空间，承载于消息、任务与 artifact 的 `metadata[uri]`（规范 §4.6.2），由 `parseDshExtension` 解析。该扩展从不标记 `required`，因此标准 peer 可忽略；DSH↔DSH peer 用它跨 workspace 关联任务与会话。

## 入站服务器

配置 `server` 时，主 agent（按 `agentId`）暴露于 A2A HTTP 传输：agent 卡片在 `/.well-known/agent-card.json`，JSON-RPC 在 `/rpc`（设置 `apiKey` 时用 Bearer 鉴权），支持 SSE 流式与 webhook 推送通知（`CreateTaskPushNotificationConfig` 族）。一个 A2A 任务即主 agent 会话上的一个消息线程；`SendMessage` 创建或续接任务，`GetTask`/`CancelTask`/`SubscribeToTask` 补全表面，每次状态转换都可向 webhook POST `{ statusUpdate }`。服务器发出携带绑定端口的 `a2a/server-started` 事件。

## 工具与命令

四个模型面工具 —— `a2a_peers`、`a2a_send`、`a2a_wait`、`a2a_cancel` —— 向已配置 peer 委托线程化对话。`/a2a` 命令面暴露本 workspace（`/a2a start` 打印 join code：端点描述经 deflate 压缩、CRC32 校验、base58 编码）并加入他人（`/a2a join <code>`），通过比较 code 的 host/port 与本机服务器选择传输：相同意味着本进程内 peer（经 `ctx.agents` 路由的 `a2a-local`），否则走 HTTP。本地 join 是**双向的**：发起 agent 也会把自己注册为本地 peer，对方在 `a2a_peers` 里能看到它，无需再次 join 即可反向发起对话。HTTP join 需要对端也加入本 workspace（双方各自暴露并互相 join）。命令面需要 `commands` 服务；工具不需要它也能工作。

## Web 连接图

Web GUI 的 A2A 标签页（`@dpskh/ui-a2a`，一个 `conversation.view` 条目）绘制真正的图：本会话位于中央，每个已注册 peer 环绕分布，每个链接对应一条 SVG 连线，每个 peer 提供手动断开按钮。它是 host 网关 `a2a` 域的纯消费者——`a2a.listPeers` 通过 `peerView` 投影注册表（传输方式、本地 agent id 或端点 host:port），`a2a.disconnect` 调用 `unregisterPeer`。wire 行形状位于本包 cordis-free 的 `./view` 出口（`A2aPeerView`），客户端代码可导入它而无需加载 host 插件。

## Model Experience

间接通过四个 `a2a_*` 工具与 `/a2a` 命令实现：它们把 peer id、任务快照、回复与 join code 投影进对话。

#### KV Cache effect

插件配置与工具定义不变时前缀稳定；peer 配置变化不改 schema。

## 已知限制与延后工作

- **仅文本消息** —— `a2a_send` 携带一条文本消息；文件与 data part 出站延后。
- **无入站 artifact** —— 远程 artifact 仅以线程历史文本呈现。
- **join code 不加密** —— code 内嵌的 apiKey 任何解码者都能读到；携带秘密的 code 只用于可信环境。
- **延后的操作** —— `ListTasks` 与 `GetExtendedAgentCard` 返回 `UnsupportedOperationError`；input-required 状态检测延后；卡片实时发现不是工具。
