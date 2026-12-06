# Claude

T3 Code drives your Claude Code installation, login, skills, and plugins.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in **Settings → Providers**. T3 Code installs Claude Code with Anthropic's installer if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser. T3 Code never asks for your Claude password.
- **Another device**: claude.ai shows a code after you sign in. Paste it into T3 Code.
- **Sign-in method**: Choose **Claude subscription** or **Anthropic Console**.
- You can still run `claude auth login` yourself, or choose **Do it in a terminal instead**. See [provider setup](./install.md#providers).

## Multiple accounts and presets

Isolate separate Claude accounts or router presets with distinct `CLAUDE_CONFIG_DIR` directories:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add a second Claude instance in **Settings → Providers** (or **Add Claude account** on mobile) pointing **CLAUDE_CONFIG_DIR path** to `~/.claude_personal` (leave empty for the default directory). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- Existing threads can only switch between Claude instances sharing the same config directory.
- Put API keys and endpoint overrides in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

- **Auto-compact threshold**: Set **Auto-compact after** (`100000`–`1000000` tokens) in the Claude instance settings to trigger summarization earlier without changing the model's context window.
- **Manual compaction**: Send `/compact` in chat.
- **Idle compaction (>200k tokens)**: Configure **Settings → Providers → Advanced → Compact idle threads** (overridable per instance):
  - **When you return** (default): Shows a **Compact** chip next to Send once Claude's prompt cache expires (~1 hour on subscriptions, 5 min on API/Bedrock/Vertex). Click it to switch to **Keep** if you want full history.
  - **Before the cache expires (beta)**: Automatically sends `/compact` shortly before the cache expires while history is still cached (falls back to **When you return** if missed).
  - **Never**: Disables idle compaction prompts.

## Prompt cache reminders

Claude keeps a conversation's prompt cache for an hour after its last turn. After
that, the next message re-reads the whole context without the cache, which is slower
and uses more of your limits. When an idle Claude conversation with at least 100k
tokens of context is 10 minutes from losing its cache, T3 Code shows a banner with a
link to it. The banner stays until you close it. Settled, snoozed and archived
conversations are skipped. Turn the banners off or change the size in **Settings →
General**; both apply to the device you set them on.

### Keep cache warm

The prompt-cache button is in the composer footer of a Claude chat. In the touch / car
layout, find it in the chat header. The button steps through three modes:

1. **Keep cache warm, then compact** (violet hourglass). The default when turning it on or
   clicking to resume a paused toggle. T3 Code pings while the budget lasts, then compacts
   before the last cache expires.
2. **Keep cache warm** (orange flame). Pings until the budget runs out, then pauses.
   Sending a message starts a fresh budget.
3. **Compact before the cache expires** (blue fold). Compacts once before expiry unless
   you write first.

New Claude threads you start from the web or mobile app begin in the violet mode, so you
don't have to remember to turn it on. Turn that off for new threads in
**Settings → Threads → Usage limits → Keep cache alive in new threads**; threads that
already exist keep their own setting.

Click once more to turn it off. Hover over the button or press and hold it on mobile to
see when the cache expires and what happens next.

Each ping goes out about five minutes before expiry, asks Claude to reply "ok", and
starts a fresh hour. Change the budget in **Settings → Threads → Usage limits → Cache keep-alive pings**
on the environment that runs the thread. The default is 8 pings in a row without a message
from you. If you set the budget below the number of pings already sent, the next sweep
pauses keep-warm or compacts in the violet mode once the thread is idle and the cache is
still live. Each ping reads the cached context and uses some of your limits.

Pings and compactions run with the client closed. They wait for an idle thread with a live
cache and skip settled, snoozed, and archived threads. Automatic compaction appears as a
`/compact` turn and skips threads whose last turn was already a compaction. In Alfred,
the cache-expiry alert offers a **Compact** button beside **Nudge**. Agents can
turn on the default with `enable_cache_keep_alive` in the `t3_thread_organize` tool or
choose a mode explicitly.

While a subagent heartbeat is running, the button's details show that the heartbeat
is keeping the cache warm. The heartbeat stops when the subagents finish.

Subagent threads started with `delegate_task` are kept warm (without compacting) while their
parent agent is, and never raise cache-expiry notices. Setting the button on a subagent thread
yourself overrides this.

## Steering, usage limits, and tasks

- **Steering**: Steered messages wait until Claude finishes its active tool calls, then enter the same turn (or queue for the next turn if Claude exits or drops them).
- **Usage limits**: Mid-turn limit hits display the window and reset time; Claude holds the turn until reset, or you can stop and resume later.
- **Task lists**: Add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the instance's **Environment → Variables** to show Claude's task list progress in web and desktop threads.
- **Auto mode**: Uses Claude Code's native auto mode (disabled if `disableAutoMode` is set in Claude's managed, user, or project settings). See [Permission modes](./permission-modes.md).

## Skills and MCP sign-in

- **Skills**: Loaded from `<CLAUDE_CONFIG_DIR>/skills`, the project's `.claude/skills` (config dir wins on name collisions), and enabled Claude plugins (e.g. `plugin:review`). Invoke via `$`. Send `disable-model-invocation` skills one per message.
- **MCP OAuth**: When a Claude MCP server needs sign-in, click **Sign in** on the thread notice, approve in your browser, and paste the final redirect URL into T3 Code (**Finish sign-in**). Connectors added on `claude.ai` authenticate there instead.

## Claude in Chrome

To use the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) in T3 Code threads, add `--chrome` to **Launch arguments** in the Claude instance settings (applies to new sessions). Requires a direct Anthropic `/login` plan—not supported with API keys, `setup-token`, Bedrock/Vertex, or WSL.

## OpenRouter and local routers

Create a separate Claude instance with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.
