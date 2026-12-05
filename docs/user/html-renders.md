# Visual replies and MCP apps

Agents can render self-contained HTML visuals (charts, diagrams, tables, image collages, mockups) and interactive MCP Apps inline in a thread on web, desktop, and mobile.

## Visual replies (HTML renders)

Ask an agent for a visual (e.g. "show this as a chart" or "make a collage of these screenshots"). The rendered page appears above the agent's reply, adapts to your light/dark theme, and runs sandboxed away from your T3 Code session.

- **Local images**: Embedded when published so they stay intact even if the original files move or are deleted. Only threads with Full access can reference a local image by path; other threads embed it as a `data:` URI.
- **Preview browser**: Before publishing, agents verify their visual with T3 Code's bundled headless Chromium (~120 MB one-time download, shared with [remote browser tabs](./remote-access.md#browser-host-setup)).
- **Network restrictions**: Previews can load public CDN assets but block private/local-network IPs. If Clash/Mihomo fake-IP DNS causes CDN loads to fail, inline the resource, add the host to `fake-ip-filter`, or switch proxy DNS to `redir-host`.

## MCP apps

MCP servers supporting the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) standard render interactive UIs directly below their tool calls (supported on Codex and Claude Code 2.1.301+ on up-to-date T3 servers).

- **Safety**: T3 Code asks before an MCP app runs non-read-only server tools, posts messages to the thread, opens links (mobile), or saves files. Navigating away from its own page stops the app.
- **Session requirement**: Apps remain viewable after a turn ends, but interacting with them requires the thread's agent session to be running.
- **Full screen**: Expand an app full screen and press `Esc` (or the corner button) to return to the thread.

## Interactive forms (Labs)

Turn on **Settings → Labs → Interactive forms** and agents can show a form, a set of choices or a card in the thread instead of asking in prose. These use [A2UI](https://a2ui.org) and T3 Code's own controls and theme.

- **Answering**: Your first answer locks the form for every device. If the agent waits on the form, your answer goes straight back to it; otherwise it arrives as your next message, queued behind a running turn. The agent can update a form in place, which opens it again.
- **Phones**: The mobile app shows each form's text and values. You can answer a form of buttons only, such as a confirmation, from your phone; a form with fields is answered on desktop or the web.
- **Other MCP servers**: A server whose tool returns an `application/a2ui+json` resource shows it under the tool call on Codex. Claude Code turns such resources into plain text, so they show as a normal tool result there.
