# @dpskh/ui-a2a

[English](README.md) | 中文

Web GUI 的 A2A 管理界面（浏览器端部分）：mesh 标签页（一个 `conversation.view` 条目）展示注册名列表——每个持久「会话↔名字」绑定带实时状态、行内改名与确认删除——与连接图并排，在线成员环绕分布，离线绑定灰显。实时动画表现谁在说话（按 `lastActivityAt` 的呼吸/脉冲圆点）与投递（`lastSendAt` 更新时光点从发送者飞向最近接收者，到达后目标泛起光晕）。对话框旁有身份徽章（`conversation.input.left`）显示本会话注册名与同一套实时圆点，其面板（`conversation.input.right`）经 `a2a.join` 动词设置新名并持久绑定。数据与动作走 host 网关的 `a2a` 域——`a2a.listPeers` / `a2a.join` / `a2a.bindingsList` / `a2a.bindingsRename` / `a2a.bindingsDelete` / `a2a.disconnect`——经共享 api client 调用，因此本插件不持有 service、不设领域 store；wire 行形状来自 `@dpskh/a2a` 包 cordis-free 的 `./view` 出口（`A2aPeerView`）。`@dpskh/a2a` 的 node 半部拥有 seam、工具与 `/a2a` 命令面；本包的 node 半部只是一个惰性 loader 座位。

`/client` 的导出接口包括插件本体（`apply`/`inject`）与注入的 api client 面类型。

## Model Experience

无：各视图只渲染 hub 状态，不产生任何模型可见内容。

#### KV Cache 影响

无。

## 已知限制与延后工作

- **轮询式存活度**——mesh 标签页与身份徽章按短轮询周期刷新；别处发生的 peer 变化会在一个轮询周期内出现。hub 到浏览器之间没有实时推送通道。
