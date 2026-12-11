# Plana: Building Executor MCP Apps

Plana renders Executor apps as standalone pages in the sidebar using the **MCP Apps** standard (`ui://` resources rendered on upstream's `McpAppFrame`, backed by [McpAppPages.ts](../../apps/server/src/mcpApps/McpAppPages.ts) and [McpAppEvents.ts](../../apps/server/src/mcpApps/McpAppEvents.ts)).

Follow this contract when authoring an Executor app (`EXECUTOR_APPS_PLATFORM=true` / `apps` 2) so it integrates with Plana's sidebar, theme, and live auto-refresh.

## 1. Expose a page tool and `ui://` resource

- Attach `_meta: { ui: { resourceUri: "ui://<app>/<page>.html" } }` to each page tool, and serve that `ui://` resource with MIME type `text/html;profile=mcp-app`.
- Leave `_meta.ui.visibility` unset (or include `"model"`) for tools Plana may open as pages; use `visibility: ["app"]` for helper/mutation tools only the page itself calls.
- Any page tool with **no required input parameters** automatically appears as a top-level entry in the sidebar **Apps** section.

## 2. Populate sidebar rows with `<app-slug>.list_items`

To list dynamic records in Plana's sidebar (for example, individual _fastigheter_), expose a `list_items` tool on the app returning:

```json
{
  "items": [
    {
      "id": "fastighet-1",
      "title": "Storgatan 12",
      "subtitle": "Stockholm",
      "tool": "show_property",
      "arguments": { "id": "fastighet-1" }
    }
  ]
}
```

Clicking a row opens `tool` with `arguments` inside the running page frame.

## 3. Support in-place updates (`ui/notifications/tool-result`)

Plana keeps visited app frames mounted and pushes fresh data without reloading the iframe—both when switching sidebar rows and on live auto-refresh.

- Always listen for repeated `ui/notifications/tool-input` and `ui/notifications/tool-result` messages over `postMessage` and re-render from `params.structuredContent` (do not assume they arrive only once at load).
- When calling tools from inside the page (`tools/call`), prefix tool names with `<app-slug>.<tool>` (derived from `hostContext.toolInfo.tool.name` in the `ui/initialize` response if the page shouldn't hardcode its slug).
- Use the host-injected CSS variables rather than hardcoding colors or fonts so the app automatically matches the organization's Plana theme and light/dark mode.

## 4. Live auto-refresh

- **In-app clicks and agent edits work automatically:** non-read-only `tools/call` calls from the page and `mcp__executor__*` tool calls made by agents in chat automatically refresh `<app-slug>.list_items` and push fresh `ui/notifications/tool-result` data to active/revisited pages.
- **External changes (webhooks, cron jobs, teammates):** declare and emit an `McpServer.event` inside your app's write transaction. While a user has Plana open, T3 subscribes to Executor's `executor.app_event` webhook (`events/subscribe`) and triggers the same sidebar + in-place page refresh automatically (and unsubscribes when no clients are connected so paused sandboxes stay idle).
