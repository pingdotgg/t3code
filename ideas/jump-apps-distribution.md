# Jump Apps distribution

## Problem

`packages/jump-apps-mcp` serves the renewal plan card as an MCP App. Today it runs from an absolute path in the user's settings. A business user can't install it, so it isn't in the Connectors list.

## Options

- **Host it in Jump's MCP.** Move the tool and the `ui://` resource into Jump's MCP. Then connecting Jump brings the cards with it. The server is dependency-free so it can move.
- **Bundle it with the app.** Ship it inside the desktop and server build and list it as a built-in connector.

## Open questions

- Agents that don't render MCP Apps, such as Antigravity and Gemini. Decide whether to fall back to a text summary or to add MCP Apps support to them.
- Which cards come next after the renewal plan.
