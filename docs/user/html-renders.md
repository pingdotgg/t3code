# Visual replies and MCP apps

Agents can render self-contained HTML visuals (charts, diagrams, tables, image collages, mockups) and interactive MCP Apps inline in a thread on web, desktop, and mobile.

## Visual replies (HTML renders)

Ask an agent for a visual (e.g. "show this as a chart" or "make a collage of these screenshots"). The rendered page appears above the agent's reply, adapts to your light/dark theme, and runs sandboxed away from your T3 Code session.

- **Find in thread** searches the text saved when a visual is published. It jumps to the matching visual and outlines it. You cannot search visuals published before this version or on a server without the headless browser.
- **Local images**: Embedded when published so they stay intact even if the original files move or are deleted. Only threads with Full access can reference a local image by path; other threads embed it as a `data:` URI.
- **Preview browser**: Before publishing, agents verify their visual with T3 Code's bundled headless Chromium (~120 MB one-time download, shared with [remote browser tabs](./remote-access.md#browser-host-setup)).
- **Network restrictions**: Previews can load public CDN assets but block private/local-network IPs. If Clash/Mihomo fake-IP DNS causes CDN loads to fail, inline the resource, add the host to `fake-ip-filter`, or switch proxy DNS to `redir-host`.

## MCP apps

MCP servers supporting the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) standard render interactive UIs directly below their tool calls (supported on Codex and Claude Code 2.1.301+ on up-to-date T3 servers).

- **Safety**: T3 Code asks before an MCP app runs non-read-only server tools, posts messages to the thread, opens links (mobile), or saves files. Navigating away from its own page stops the app.
- **Session requirement**: Apps remain viewable after a turn ends, but interacting with them requires the thread's agent session to be running.
- **Full screen**: Expand an app full screen and press `Esc` (or the corner button) to return to the thread.

## Minis

A mini is a small app pinned to a thread and connected to its agent. Ask the agent for one (e.g. "pin a bug list to this thread"), or choose **Pin as mini** on an MCP app.

- **Look and open**: Hover the icon for a summary. Click it to open the mini beside the chat; right-click for **Open over chat** and other options. On mobile, minis sit above the message box: tap one to open it on its own page, or hold it for its news and options.
- **While closed**: On web and desktop, up to four minis run from when you open the thread, so they can report news, and one you open keeps running after you close it. On mobile a closed mini stops, unless you hold it and turn on **Keep running when closed**; it then runs while its thread is open.
- **Shared data**: The mini and the agent read and change the same saved data, so a mini an agent writes can update while it is open. An MCP app updates only if it supports this.
- **Messages**: A mini can message the agent only after you click or type in it. In the mobile app T3 Code asks first when it cannot tell that you tapped. Its messages end with "(Sent from the … mini)".
- **Network**: Minis an agent writes cannot load anything from the network.
