# @dpskh/a2a — Agent2Agent mesh for the DeepSeek Harness

English | [中文](README.zh.md)

One package, one entry plugin. Mounting `@dpskh/a2a` 0.2 provides the **hub-based A2A mesh**: a durable project/member registry and inbox (over the storage domain), an optional hub HTTP server, the mesh client (join/heartbeat/idle-aware injection/ack), the `a2a_*` tools, and the `/a2a` command surface. Delivery is **at-least-once** with idempotent sends, ordered acknowledgment, and delivery receipts — hub-mesh reliability on a trusted private network.

## Configuration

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

The hub needs a routed storage backend: mount `@deepseek-ai/dsh-storage`, a backend (`storage-json` or `storage-sqlite`), and `@deepseek-ai/dsh-storage-domain` with the backend routed to the `a2a` domain. The entry plugin composes the hub host service (`ctx.a2aHub`), the mesh client (`ctx.a2aMesh`), and — when a mesh is configured — the tool and command plugins (cordis activates them by their inject dependencies).

## The mesh

- **Hub** (`ctx.a2aHub`): authoritative project registry, lease-guarded membership (`register`/`heartbeat`/`unregister` — heartbeat and unregister must present the lease token issued at registration, so a stale process cannot refresh a replacement lease), and the durable inbox. Liveness is derived at read time: `online`/`stale`/`offline`.
- **Inbox**: at-least-once delivery per `(project, recipient)` stream. `msgId` is an idempotency key (retrying the same body returns the original envelope, including after acknowledgment; reusing it for different content fails with `A2A_MESSAGE_ID_CONFLICT`). Reading never advances the cursor; only `inbox.ack` does — one chain slot validates order, records the acknowledgment ledger, advances the cursor, and inserts a `delivery_receipt` into the sender's inbox (receipts are never receipted). Crashes redeliver; consumers deduplicate by `msgId`.
- **Mesh client** (`ctx.a2aMesh`): per-agent membership — each agent id that joins holds its own lease, inbox cursor, and delivery set on the hub. Join/leave, send, one-off inbox inspection, and the poll pipeline read every joined agent's inbox, inject pending messages into that agent's session (idle agents get a follow-up turn, busy agents plain context injection), and acknowledge every pending envelope in stream order — delivery receipts included, so a receipt ahead of a message can never stall the stream. Memberships track their agent's lifetime: a disposed agent's lease is unregistered automatically (a closed session never shows as `online`), and one membership's poll failure is isolated — the other members keep delivering and the failed batch retries on the next cycle. `a2a/mesh-changed` events announce membership transitions. `hubUrl` is optional: when omitted, the client follows the in-process hub host's actual bound address (port-range walk included) — set it explicitly only for a remote hub.
- **Bindings** (`persistBindings`, default on): the hub durably remembers each session↔register-name relationship (any registration with a `sessionId` upserts it, including `--as` names; unregistration keeps it). A later join without an explicit name restores the session's last registered name instead of falling back to the session id; set `persistBindings: false` for the pre-binding one-shot behavior. `autoRejoin` (default on) extends this to the session lifecycle: when an agent with a persisted binding registers (a session reopens), the mesh service joins it back under the restored name automatically — fresh sessions without a binding never join uninvited, and failures degrade to a warning. Bindings are project-scoped and survive members going offline; the registry exposes `listBindings`/`renameBinding`/`deleteBinding` (display names are UI-owned), and the host gateway projects them as the `a2a.bindingsList`/`bindingsRename`/`bindingsDelete` domain methods.
- **Activity**: member rows record `lastActivityAt`/`lastSendAt` on real send/ack traffic (heartbeats only advance `lastSeenAt`), so consumers can tell a busy member from a merely heartbeating one and animate delivery.
- **Reply reminder**: an inbound message expects a reply unless the sender marked `expect_reply: false` (absent means true). When a joined agent tries to end a turn with an unanswered expect-reply message, the mesh injects one reminder per turn into that agent's next-step inbox (rewind-guard style), so the model replies with `a2a_send` instead of closing on the peer; a deliberate "no reply needed" decision is never looped.

## Tools and commands

- `a2a_peers` — list the joined project's members with liveness, pid, cwd, and capabilities.
- `a2a_send` — queue a mesh message (the reply arrives passively: injected as an "a2a" sourced message — never wait or poll after send). Pass `expect_reply: false` for notifications and confirmations that need no answer.
- `a2a_inbox` — one-off pending inspection (recovery only).
- `/a2a hub status`, `/a2a project create|list|delete`, `/a2a join <project> [--as <agentId>]`, `/a2a leave`, `/a2a list [--all]`, `/a2a send <agentId> <text...> [--reply-to <msgId>]`, `/a2a inbox`.

## Web connection graph

The web GUI's A2A tab (`@dpskh/ui-a2a`, a `conversation.view` entry) is the mesh management surface with two tabs: **Connect** (a register-name list — every persisted binding with live status, inline rename, and confirm-delete — beside the connection graph, online members on the orbit and offline bindings greyed out) and **Projects** (the hub project list, a create-project form, and a join/leave card for the configured project). Live animation shows who is talking (breath/pulse dots by `lastActivityAt`) and delivery (a dot flies from the sender to its last recipient on new `lastSendAt`, then the target rings). Beside the composer, an identity badge (`conversation.input.left`) shows the session's register name with the same live dot, and its panel floats above the input (`conversation.input.overlay`, absolute — it never widens or pushes the composer) to set a new name through the `a2a.join` verb. Everything is a pure consumer of the host gateway's `a2a` domain (`a2a.listPeers` / `a2a.join` / `a2a.projectsList` / `a2a.projectCreate` / `a2a.bindingsList` / `a2a.bindingsRename` / `a2a.bindingsDelete` / `a2a.disconnect`); the wire row shape lives in this package's cordis-free `./view` outlet (`A2aPeerView`), importable by client code without pulling the host plugin.

## Trust model

The mesh assumes a fully trusted private network: hub endpoints do not authenticate callers, and caller-supplied project and member identities are trusted claims. Do not expose a hub to the public Internet or an untrusted network.

## Model Experience

Indirectly, through the `a2a_*` tools and the `/a2a` command, which project member ids, message refs, and join outcomes into the conversation, and through the injected inbound envelopes (an "a2a" sourced context/follow-up message per delivered message).

#### KV Cache effect

Prefix-stable while the plugin config and tool definitions are unchanged; project or membership changes do not alter the schemas.

## Known Limitations and Deferred Work

- **Text-only messages** — `a2a_send` carries one text message; file and data parts are deferred.
- **Single hub per client** — a mesh client joins one hub at a time; multi-hub fan-out is deferred.
- **In-memory receipts** — the delivery-receipt text is informational; rich delivery metadata is deferred.
