# @dpskh/ui-a2a

English | [中文](README.zh.md)

A2A management surface for the web GUI, browser half: the mesh tab (a `conversation.view` entry) shows a connect form when the session is not present, else the live roster — every currently online member — beside the connection graph with online members on the orbit. Beside the composer, an identity badge (`conversation.input.left`) shows the session's roster name with a live dot, and its panel (`conversation.input.overlay`) connects or disconnects the session's presence through the `a2a.connect` verb. Data and verbs ride the host gateway's `a2a` domain — `a2a.listPeers` / `a2a.connect` / `a2a.projectsList` / `a2a.projectCreate` / `a2a.disconnect` — through the shared api client, so the plugin owns no service and no domain store; the wire row shape comes from the `@dpskh/a2a` package's cordis-free `./view` outlet (`A2aPeerView`). The node half of `@dpskh/a2a` owns the seams, tools, and `/a2a` command surface; this package's node half is an inert loader seat.

The `/client` export surface is the plugin body (`apply`/`inject`) and the injected api-client face type.

## Model Experience

None, as the views render hub state and produce no model-visible content.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Polled roster** — the mesh tab and the identity badge refresh on a short poll cadence; a peer change made elsewhere appears within one poll interval. There is no live push channel from the hub to the browser.
