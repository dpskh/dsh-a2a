# @dpskh/a2a —— DeepSeek Harness 的 Agent2Agent mesh

[English](README.md) | 中文

一个包、一个入口插件。挂载 `@dpskh/a2a` 0.2 即获得**基于 Hub 的 A2A mesh**：持久化的项目/成员注册表与收件箱（基于 storage 域）、可选的 hub HTTP 服务器、mesh 客户端（join/心跳/空闲感知注入/ack）、`a2a_*` 工具族与 `/a2a` 命令面。投递是**至少一次**的，带幂等发送、有序确认与投递回执——hub mesh 可靠性，运行于可信私有网络。

## 配置

```yaml
- id: a2a
  name: '@dpskh/a2a'
  config:
    hub:                      # optional: run the mesh hub server
      host: 127.0.0.1
      port: 43123             # base bind port
      maxPort: 43223          # optional: walk up on EADDRINUSE
    mesh:                     # optional: mesh client
      project: main           # hubUrl omitted: follow the in-process hub
      agentId: main           # defaults to the joining session's agent id
      persistBindings: true   # remember session↔register-name bindings
      autoRejoin: true        # a bound session rejoins when its agent opens
      pollIntervalMs: 1000    # inbox poll cadence
      heartbeatMs: 5000       # lease refresh cadence
```

Hub 需要路由的存储后端：挂载 `@deepseek-ai/dsh-storage`、一个后端（`storage-json` 或 `storage-sqlite`）与 `@deepseek-ai/dsh-storage-domain`，并把后端路由到 `a2a` 域。入口插件组合 hub 主机服务（`ctx.a2aHub`）、mesh 客户端（`ctx.a2aMesh`），并在配置 mesh 时组合工具与命令插件（cordis 按它们的 inject 依赖激活）。

## Mesh

- **Hub**（`ctx.a2aHub`）：权威项目注册表、租约保护的成员关系（`register`/`heartbeat`/`unregister`——心跳与注销必须携带注册时签发的租约 token，旧进程无法刷新新租约），以及持久化收件箱。存活度在读取时派生：`online`/`stale`/`offline`。
- **收件箱**：按 `(project, recipient)` 流至少一次投递。`msgId` 是幂等键（重试同一 body 返回原始信封，含确认之后；换内容复用会以 `A2A_MESSAGE_ID_CONFLICT` 失败）。读取不推进游标；只有 `inbox.ack` 会——一个链槽内校验顺序、记录确认台账、推进游标，并向发送方收件箱插入 `delivery_receipt`（回执永不再回执）。崩溃后重投；消费端按 `msgId` 去重。
- **Mesh 客户端**（`ctx.a2aMesh`）：按 agent 的成员身份——每个 join 的 agent id 在 hub 上持有自己的租约、收件箱游标与投递集合。join/leave、发送、一次性收件箱检查，以及轮询管线：读取每个已加入 agent 的收件箱，把待处理消息注入该 agent 的会话（空闲 agent 获得后续 turn，忙碌 agent 获得纯上下文注入），并按流顺序确认每一个待处理信封——包括投递回执，因此回执排在消息之前也不会卡住流。成员身份跟随 agent 的生命周期：agent 被 dispose 时其租约自动注销（关闭的会话不会显示为 `online`）；某个成员的轮询失败会被隔离：其余成员照常投递，失败批次留待下一轮重试。`a2a/mesh-changed` 事件宣告成员关系变化。`hubUrl` 可选：省略时客户端跟随同进程 hub 主机实际绑定的地址（含端口范围递增）；仅远程 hub 才需要显式设置。
- **绑定**（`persistBindings`，默认开）：hub 持久记住每个「会话↔注册名」关系（任何带 `sessionId` 的注册都会 upsert 它，含 `--as` 名；注销后保留）。之后不带显式名字的 join 会恢复该会话上次的注册名，而非回退到会话 id；设 `persistBindings: false` 则退回无绑定的单次行为。`autoRejoin`（默认开）把这一行为扩展到会话生命周期：当带持久绑定的 agent 注册时（会话重新打开），mesh 服务自动以恢复的名字把它 join 回来——没有绑定的新会话绝不会不请自来，失败降级为告警。绑定按项目作用域，成员离线后仍保留；注册表暴露 `listBindings`/`renameBinding`/`deleteBinding`（displayName 归 UI 所有），host 网关以 `a2a.bindingsList`/`bindingsRename`/`bindingsDelete` 域方法投影。
- **活动**：成员行在真实的 send/ack 流量上记录 `lastActivityAt`/`lastSendAt`（心跳只推进 `lastSeenAt`），消费端可区分忙碌成员与仅心跳成员，并可为投递做动画。
- **回复提醒**：入站消息默认期待回复，除非发送方标记 `expect_reply: false`（缺省即 true）。当已加入的 agent 试图带着未回复的 expect-reply 消息结束回合时，mesh 会往该 agent 的 next-step inbox 注入每回合一次的提醒（rewind guard 风格），让模型用 `a2a_send` 回复而不是对端落空；刻意「无需回复」的决定绝不会被循环提醒。

## 工具与命令

- `a2a_peers` —— 列出已加入项目的成员（存活度、pid、cwd、能力）。
- `a2a_send` —— 排队一条 mesh 消息（回复被动到达：以 "a2a" 来源消息注入——发送后绝不等待或轮询）。无需答复的通知与确认可传 `expect_reply: false`。
- `a2a_inbox` —— 一次性待处理检查（仅恢复用）。
- `/a2a hub status`、`/a2a project create|list|delete`、`/a2a join <project> [--as <agentId>]`、`/a2a leave`、`/a2a list [--all]`、`/a2a send <agentId> <text...> [--reply-to <msgId>]`、`/a2a inbox`。

## Web 连接图

Web GUI 的 A2A 标签页（`@dpskh/ui-a2a`，一个 `conversation.view` 条目）是 mesh 管理台，含两个标签：**连接**（注册名列表——每个持久绑定带实时状态、行内改名与确认删除——与连接图并排，在线成员环绕分布、离线绑定灰显）与**项目**（hub 项目列表、创建项目表单、以及配置项目的加入/离开卡）。实时动画表现谁在说话（按 `lastActivityAt` 的呼吸/脉冲圆点）与投递（`lastSendAt` 更新时光点从发送者飞向最近接收者，到达后目标泛起光晕）。对话框旁有身份徽章（`conversation.input.left`）显示本会话注册名与同一套实时圆点，其面板悬浮在输入框上方（`conversation.input.overlay`，绝对定位——绝不撑开或推移输入框），经 `a2a.join` 动词设置新名。所有界面都是 host 网关 `a2a` 域（`a2a.listPeers` / `a2a.join` / `a2a.projectsList` / `a2a.projectCreate` / `a2a.bindingsList` / `a2a.bindingsRename` / `a2a.bindingsDelete` / `a2a.disconnect`）的纯消费者；wire 行形状位于本包 cordis-free 的 `./view` 出口（`A2aPeerView`），客户端代码可导入它而无需加载 host 插件。

## 信任模型

Mesh 假设完全可信的私有网络：hub 端点不认证调用方，调用方提供的项目与成员身份是可信声明。不要把 hub 暴露到公网或不可信网络。

## Model Experience

间接通过 `a2a_*` 工具与 `/a2a` 命令实现：它们把成员 id、消息引用与 join 结果投影进对话，入站信封也以 "a2a" 来源的上下文/后续消息注入。

#### KV Cache 影响

插件配置与工具定义不变时前缀稳定；项目或成员变化不改变 schema。

## 已知限制与延后工作

- **纯文本消息** —— `a2a_send` 只携带一条文本消息；文件与数据 part 延后。
- **每客户端单 hub** —— 一个 mesh 客户端同一时间只加入一个 hub；多 hub 扇出延后。
- **内存回执** —— 投递回执文本仅作告知；富投递元数据延后。
