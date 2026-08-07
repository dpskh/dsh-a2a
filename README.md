# @dpskh/ui-a2a

English | [中文](README.zh.md)

A2A connection-graph page for the web GUI, browser half: one `conversation.view` tab (order 20, after Trajectory) draws a real graph — this session at the center, every registered a2a peer on an orbit around it, and one SVG edge per link from the session node to the peer node. Data and verbs ride the host gateway's `a2a` domain — `a2a.listPeers` / `a2a.disconnect` — through the shared api client, so the plugin owns no service and no domain store; the wire row shape comes from the `@dpskh/a2a` package's cordis-free `./view` outlet (`A2aPeerView`). Each peer node shows its transport badge (`local` / `http`), name, and target (the in-process agent id, or the endpoint host:port), with a manual disconnect button; disconnecting removes the node and its edge optimistically and surfaces the settled RPC error inline when the host rejects it (including the loud `internal` error when the deployment omits `@dpskh/a2a`). A refresh button re-lists on demand. The node half of `@dpskh/a2a` owns the seams, tools, and `/a2a` command surface; this package's node half is an inert loader seat.

The `/client` export surface is the plugin body (`apply`/`inject`), the `A2aView` component, and the injected api-client face type.

## Model Experience

None: the view reads the peer registry and produces no model-visible content.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Snapshot graph** — peers are listed when the tab opens and after each manual action; a peer change made elsewhere (a new join in another session) appears after Refresh or re-opening the tab. There is no live push channel from the peer registry to the browser.
