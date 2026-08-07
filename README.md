# @dpskh/a2a — Agent2Agent interop for the DeepSeek Harness

English | [中文](README.zh.md)

One package, one entry plugin. Mounting `@dpskh/a2a` provides the whole A2A capability: the standard [Agent2Agent protocol](https://agent2agent.info) vocabulary (spec 1.0.0, JSON-RPC binding) as typed wire shapes, a boundary-validating codec, the peer and client-transport registries, the HTTP transport, an optional inbound server that bridges A2A tasks onto the main agent's session, the model-facing `a2a_*` tools, and the `/a2a` command surface with join codes. It complements MCP (agent-to-tool) for agent-to-agent work and is the standard interop dialect between harness workspaces; the DSH-private `subagent-dsh-sdk` path remains the deep-control dialect.

## Configuration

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

The entry plugin composes child plugins via `ctx.plugin`: the two seam services, the HTTP client transport, the tool family (and `/a2a` commands), and — when `server` is configured — the inbound server. Each child plugin declares its own `inject`, so cordis activates them in dependency order and owns their disposers.

## Seams

- `ctx.a2aPeers` — the remote-agent peer registry: `registerPeer(peer)` (duplicate ids rejected with `A2A_DUPLICATE_PEER`), `list()` / `get(id)`, and `unregisterPeer(id)` for manual disconnects. Lifecycle events: `a2a/peer-added` after each registration commits, `a2a/peer-removed` on disposal. The `a2a-invariant` companion asserts the event stream stays consistent with the registry contract.
- `ctx.a2aClients` — the client-transport registry: `registerClientProvider(provider)`, with `request`/`stream` resolving the provider per peer. A peer's `transport` field pins the provider (`a2a-http` or `a2a-local`); omitted peers keep the legacy auto-selection.

## Wire vocabulary and codec

Types mirror the camelCase JSON serialization mandated by spec §5.5; enums use the uppercase proto names (`TASK_STATE_*`, `ROLE_USER`/`ROLE_AGENT`). The codec validates at the wire boundary: `parseAgentCard`, `parseTask`, `parseMessage`, `parsePart`, `parseArtifact`, `parseSendMessageRequest`/`parseSendMessageResponse`, `parseGetTaskRequest`, `parseCancelTaskRequest`, `parseSubscribeToTaskRequest`, the push-notification-config parsers, and `parseJsonRpcMessage`, plus `serializeJsonRpcRequest`/`serializeJsonRpcSuccess`/`serializeJsonRpcError` and `a2aErrorNameForCode`. Unknown fields are ignored for forward compatibility; malformed input throws `A2aError` with a shape-family code and a dotted path.

`DSH_EXTENSION_URI` identifies the DSH extension namespace, carried in `metadata[uri]` on messages, tasks, and artifacts (spec §4.6.2) and parsed by `parseDshExtension`. The extension is never `required`, so standard peers ignore it; DSH↔DSH peers use it to correlate tasks and sessions across workspaces.

## Inbound server

When `server` is configured, the main agent (by `agentId`) is exposed over the A2A HTTP transport: the agent card at `/.well-known/agent-card.json`, JSON-RPC at `/rpc` (Bearer `apiKey` when set), SSE streaming, and webhook push notifications (`CreateTaskPushNotificationConfig` family). One A2A task is a message thread on the main agent's session; `SendMessage` creates or continues tasks, `GetTask`/`CancelTask`/`SubscribeToTask` complete the surface, and every state transition can POST a `{ statusUpdate }` webhook. The server emits `a2a/server-started` with the bound port.

## Tools and commands

The four model-facing tools — `a2a_peers`, `a2a_send`, `a2a_wait`, `a2a_cancel` — delegate threaded conversations to configured peers. The `/a2a` command surface exposes this workspace (`/a2a start` prints a join code: the endpoint descriptor deflate-compressed, CRC32-checksummed, and base58-encoded) and joins others (`/a2a join <code>`), choosing the transport by comparing the code's host/port with the local server's: identical means an in-process peer routed through `ctx.agents` (`a2a-local`), anything else goes over HTTP. Local joins are **bidirectional**: the invoking agent is registered as a local peer of its own, so the joined agent sees it in `a2a_peers` and can start a conversation back without a second join. HTTP joins need the peer side to join this workspace too (each side exposes itself and joins the other). The command surface requires the `commands` service; the tools work without it.

## Web connection graph

The web GUI's A2A tab (`@dpskh/ui-a2a`, a `conversation.view` entry) draws a real graph: this session at the center, every registered peer on an orbit around it, and one SVG edge per link, with a manual disconnect per peer. It is a pure consumer of the host gateway's `a2a` domain — `a2a.listPeers` projects the registry through `peerView` (transport, local agent id, or endpoint host:port), `a2a.disconnect` calls `unregisterPeer`. The wire row shape lives in this package's cordis-free `./view` outlet (`A2aPeerView`), importable by client code without pulling the host plugin.

## Model Experience

Indirectly, through the four `a2a_*` tools and the `/a2a` command, which project peer ids, task snapshots, replies, and join codes into the conversation.

#### KV Cache effect

Prefix-stable while the plugin config and tool definitions are unchanged; peer configuration changes do not alter the schemas.

## Known Limitations and Deferred Work

- **Text-only messages** — `a2a_send` carries one text message; file and data parts are outbound-deferred.
- **No inbound artifacts** — remote artifacts arrive as thread history text only.
- **Join codes are not encrypted** — an apiKey embedded in a code is readable by anyone who decodes it; use codes carrying secrets only in trusted environments.
- **Deferred operations** — `ListTasks` and `GetExtendedAgentCard` return `UnsupportedOperationError`; input-required state detection is deferred; agent-card live discovery is not a tool.
