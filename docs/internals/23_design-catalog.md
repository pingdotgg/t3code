# Design pattern catalog

A library of 2,400+ recorded real-world UI interactions, each with a DESIGN.md guide, exposed to agents as seven read-only `designcatalog_*` MCP tools. A thread that designs or builds UI can look up gestures, transitions and motion instead of browsing GitHub. The server-scoped Labs setting `designCatalogEnabled` gates all of it; it is **on by default**, so every session carries the tools and a one-line routing hint.

The data is the [21ar/open-ui](https://github.com/21ar/open-ui) library. Nothing here relates to [OpenUI answers in chat](./22_openui.md) (thesysdev's OpenUI, flag `openUiEnabled`, tools none). The names differ on purpose: the setting is `designCatalogEnabled`, the tools are `designcatalog_*`, the Labs row says "Design pattern catalog".

## Nothing ships with The Hub

The upstream library has no LICENSE file and its README grants nothing, so we have no right to redistribute it. It is also over 1.7 GB, mostly recordings. The server therefore fetches from GitHub at runtime and keeps a distilled copy on disk. Tool results link to GitHub for media and never proxy it. If upstream adds a licence, revisit: even then the recordings are not ours to host.

## How the cache works

[DesignCatalogService](../../apps/server/src/designCatalog/DesignCatalogService.ts) owns it.

- **No network at startup.** Building the layer reads nothing. The first tool call that needs the catalog, or `designcatalog_refresh_catalog`, downloads five index files (~20 MB, mostly `shots.json`) and writes `design-catalog/catalog.json` under the state directory. Each guide is kept beside it on first read.
- **The download belongs to the service, not the caller.** It runs in a fiber the service owns, as Studio's pack installs do. A tool call waits 20 s, then answers "still downloading, call again" while the download goes on. An audited tool timeout is shorter than a cold download can be, so a caller that held the download would lose it.
- **Every URL is pinned to one commit.** A refresh resolves `main` to a SHA and builds the index, guide fetches and links from it, so a link given to a user never changes under them. If the lookup fails it falls back to `main`.
- **A stale catalog beats none.** A failed refresh keeps the cached copy and says so. A refresh drops cached guides of other revisions.
- **Clear the in-flight marker before publishing the result.** Otherwise a caller arriving right after a download joins the finished one and gets a stale result. [The test](../../apps/server/src/designCatalog/DesignCatalogService.test.ts) covers it.

## What the index gets right that the raw files do not

- **Apps come from `guides/index.json`** (about 750), not `apps.json` (503). The guide index also names the product of every app site and motion piece. `apps.json` supplies category and intro where it has them.
- **Tags come from each record's `Interaction` list and `interaction_groups`.** `tags.json` is only the 124 motion tags. A "pattern" is a tag of the `Patterns` group.
- **Source ids are strings.** `0393` keeps its zero. The ten-digit reference code is the identifier.
- **Paths are percent-encoded per segment** (`[untitled]`, `Air India`).
- **The raw `video.mp4` is served as `application/octet-stream`**, so a browser downloads it. `designcatalog_get_media` returns GitHub's blob page, which plays it, beside the raw download.
- **A guide's relative links become absolute** and pinned, or an agent following one would leave the repository.
- **`kind` defaults to shots and app sites.** The 199 motion pieces are brand reels, not UI behavior, so they appear only when asked for.

## Tool shape

The tools follow the Truly Free MCP standard (`packages/ts/mcp-toolkit/GUIDELINES.md` in Truly-Free-Inc/trulyfree): `<domain>_<verb>_<noun>`, annotated, an output schema, bounded results with `truncated` and `next`, errors that name the next call. All are `readOnlyHint` except `designcatalog_refresh_catalog`, which writes only the server's own cache. All are `openWorldHint` true because they can fetch from GitHub. Results are compact text, never the raw index. Definitions are snapshotted in [tools.test.ts](../../apps/server/src/mcp/toolkits/designCatalog/tools.test.ts).

`designcatalog_find_patterns` follows the upstream manual's advice: one close match, then entries that differ by app and by tags.

## Gating

Three layers, all keyed on `designCatalogEnabled`, which `/mcp` reads per request:

1. `threadsWhileDesignCatalogOn` hides the tools from `tools/list` and refuses calls to them.
2. Each handler refuses again, so a caller that skips discovery still gets "turn it on in Labs".
3. The routing line in the agent instructions is added only while it is on (Claude and Codex paths). Other providers get the tools without the routing line, so each tool's description carries its own when-to-use.

## Surfaces

The toggle is in web Labs, which desktop also shows. Mobile has no server Labs toggles, and the tools are server side, so a thread started from a phone gets them when the host has the flag on. There is no RPC or UI for refresh: agents and the first-use download cover it.

## Context cost

On by default means every session pays. Keep descriptions to what an agent needs to pick the tool. Clients that defer MCP tools (Claude Code's tool search) show only names until a tool is needed. `mcpToolListJsonBytes` counts all seven in full, flag on or off, so growth needs the `agent-context-increase` label.
