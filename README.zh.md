# @dpskh/ui-a2a

[English](README.md) | 中文

Web GUI 的 A2A 连接图页面（浏览器端部分）：一个 `conversation.view` 标签页（order 20，位于 Trajectory 之后）绘制真正的图——本会话位于中央，每个已注册的 a2a peer 环绕分布在其轨道上，每个链接对应一条从会话节点指向 peer 节点的 SVG 连线。数据与动作走 host 网关的 `a2a` 域——`a2a.listPeers` / `a2a.disconnect`——经共享 api client 调用，因此本插件不持有 service、不设领域 store；wire 行形状来自 `@dpskh/a2a` 包 cordis-free 的 `./view` 出口（`A2aPeerView`）。每个 peer 节点显示传输徽标（`local` / `http`）、名称与目标（本进程 agent id，或端点 host:port），并提供手动断开按钮；断开成功后该节点与其连线被乐观移除，host 拒绝时（包括部署未挂载 `@dpskh/a2a` 时的 loud `internal` 错误）错误内联呈现。刷新按钮可随时重新拉取。`@dpskh/a2a` 的 node 半部拥有 seam、工具与 `/a2a` 命令面；本包的 node 半部只是一个惰性 loader 座位。

`/client` 的导出接口包括插件本体（`apply`/`inject`）、`A2aView` 组件与注入的 api client 面类型。

## Model Experience

无：本视图只读取 peer 注册表，不产生任何模型可见内容。

#### KV Cache 影响

无。

## 已知限制与延后工作

- **快照式图**——peer 在标签页打开时与每次手动操作后列出；别处发生的 peer 变化（如另一会话中新增 join）需要刷新或重新打开标签页才能看到。peer 注册表到浏览器之间没有实时推送通道。
