# @dpskh/ui-a2a

English | [中文](README.zh.md)

A2A management surface for the web GUI, browser half: the mesh tab (a `conversation.view` entry) shows the register-name list — every persisted session↔name binding with live status, inline rename, and confirm-delete — beside the connection graph, online members on the orbit with offline bindings greyed out. Live animation shows who is talking (breath/pulse dots by `lastActivityAt`) and delivery (a dot flies from the sender to its last recipient on new `lastSendAt`, then the target rings). Beside the composer, an identity badge (`conversation.input.left`) shows the session's register name with the same live dot, and its panel (`conversation.input.right`) sets a new name through the `a2a.join` verb, which persists the binding. Data and verbs ride the host gateway's `a2a` domain — `a2a.listPeers` / `a2a.join` / `a2a.bindingsList` / `a2a.bindingsRename` / `a2a.bindingsDelete` / `a2a.disconnect` — through the shared api client, so the plugin owns no service and no domain store; the wire row shape comes from the `@dpskh/a2a` package's cordis-free `./view` outlet (`A2aPeerView`). The node half of `@dpskh/a2a` owns the seams, tools, and `/a2a` command surface; this package's node half is an inert loader seat.

The `/client` export surface is the plugin body (`apply`/`inject`) and the injected api-client face type.

## Model Experience

None, as the views render hub state and produce no model-visible content.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Polled liveness** — the mesh tab and the identity badge refresh on a short poll cadence; a peer change made elsewhere appears within one poll interval. There is no live push channel from the hub to the browser.
