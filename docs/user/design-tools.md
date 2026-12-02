# Design tools

Use Paper or Pen from a thread with a provider that supports external MCP servers.
Open **Settings → Design tools**, choose the environment that runs your agent, and add a preset.

- **Paper hosted** connects the environment to Paper's hosted service. Start a thread and ask the agent to use Paper. Choose **Sign in** in the thread when prompted. Paper Desktop can stay closed. Codex and Claude Code support in-thread MCP sign-in.
- **Paper Desktop** works with a file open in Paper Desktop on the environment's machine. Opening Paper Desktop installs the Paper CLI. Make sure the agent can find `paper` on that machine's PATH.
- **Pen** works with a `.pen` file open in the Pen desktop app on the environment's machine. The [Pen CLI package](https://docs.pen.dev/getting-started/installation#cli) includes the MCP executable in `dist/out`. Put the executable for that machine's platform on the agent's PATH. The preset shows its filename.

For either local preset, sign in to the desktop app on that machine, then start a thread on the same environment and ask the agent to use it. A phone or browser can control the thread from anywhere.

T3 Code saves the tool configuration. Your desktop app or agent provider handles sign-in and stores your Pen or Paper credentials. You can turn a preset off or remove it in **Settings → Design tools**.
