# dsh-a2a — standalone A2A plugin repository

This repository distributes the DeepSeek Harness A2A plugins as standalone
packages, extracted from the `deepseek-harness` monorepo (`packages/a2a/`).
The monorepo remains the source of truth: code changes land and are tested
there, and this repository is a synchronized mirror of the full commit
history.

## Packages

| Package | Location | Role |
|---|---|---|
| [`@dpskh/a2a`](README.md) | repository root | Realtime A2A mesh plugin: hub host (project registry + immutable message history over the storage domain, with an optional WebSocket server at `/v1/connect`, protocol version 3), mesh client (one WebSocket presence per joined agent with serial injection and per-session connection memory), the `a2a_peers` / `a2a_message` / `a2a_history` tools, and the `/a2a` command surface. |
| [`@dpskh/ui-a2a`](ui-a2a/README.md) | `ui-a2a/` | Browser plugin: the A2A panel and connection-graph `conversation.view` tab (live roster, connect form, orbit graph) over the host `a2a` domain. |

`@dpskh/a2a` sits at the repository root so it can be installed directly from
git:

```json
{
  "dependencies": {
    "@dpskh/a2a": "github:dsh-external/dsh-a2a#main"
  }
}
```

`@dpskh/ui-a2a` lives in a subdirectory, which git dependencies cannot
address; install it by cloning this repository and using a local path, or wait
for an npm publication:

```json
{
  "dependencies": {
    "@dpskh/a2a": "github:dsh-external/dsh-a2a#main",
    "@dpskh/ui-a2a": "file:../dsh-a2a/ui-a2a"
  }
}
```

## Peer dependencies

Both plugins are consumers of the harness host and declare their host
services as `peerDependencies` (`cordis`, the `@deepseek-ai/dsh-*` seams, and
for the browser half the client runtime/slot packages). A consuming
application must provide them; the plugins add no bundled runtime besides
`schemastery` (a2a) and React (ui-a2a).

Build artifacts are not tracked: `lib/` and `node_modules/` stay ignored, so
the history carries source only. A host loads the plugins by building them
from this source (`pnpm install && pnpm run build:lib` inside the monorepo, or
the package's own build) or from a future npm publication.

## Tests and development

The `tests/` suites are kept in the mirror but run inside the
`deepseek-harness` monorepo, where the workspace dev dependencies
(`@deepseek-ai/dsh-*`, vitest, jsdom, testing-library) resolve. To sync
changes from the monorepo, re-extract the subtree history and push it:

```sh
git subtree split --prefix=packages/a2a/a2a -b split-a2a-core
git subtree split --prefix=packages/a2a/ui-a2a -b split-a2a-ui
# assemble: core history + ours-merge of the ui history under ui-a2a/
git push --force a2a split-a2a-core:main
```

Keep the bilingual README pair in sync (`README.i18n.yaml` records the
confirmed-consistent hashes; re-record with
`pnpm run verify-translation-pairing --write`).
