# Design tools

Use Paper or Pen from a thread with a provider that supports external MCP servers.
Open **Settings → Design tools** and choose the environment that runs your agent.

- **Paper hosted** connects the environment to Paper's hosted service. Add the preset, start a thread, and ask the agent to use Paper. Choose **Sign in** in the thread when prompted. Paper Desktop can stay closed. Codex and Claude Code support in-thread MCP sign-in.
- **Paper Desktop** installs the Paper CLI when you open the app. Add the preset and keep a design file open in Paper Desktop on the environment's machine. Start a thread on that environment and ask the agent to use Paper Desktop.
- **Pen** sets up supported coding agents. In Pen on the environment's machine, open **Settings → MCP** and turn on your agent. With a `.pen` file open in Pen, start a thread on that environment and ask the agent to use Pen. See [Pen's setup guide](https://docs.pen.dev/getting-started/ai-integration#connect-an-external-mcp-client).

Pen lists Claude Code CLI, Codex CLI, Gemini CLI, Antigravity 2.0, OpenCode CLI, Kiro CLI, and Claude Desktop as desktop integrations. ChatGPT desktop and the Codex IDE extension share the Codex CLI configuration. See [Pen's installation guide](https://docs.pen.dev/getting-started/installation#connect-an-ai-client-with-mcp).

Your desktop app or agent provider handles sign-in. You can turn Paper presets off or remove them in **Settings → Design tools**. To turn off Pen for an agent, use **Settings → MCP** in Pen.
