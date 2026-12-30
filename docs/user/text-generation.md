# Text generation models

T3 Code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (**Add text generator** on mobile; stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. On mobile, **Test** and **Models** are on the generator's own page; pull the list down to refresh it. Disabling or removing a generator falls back to the environment's default text generation model.

## When the model's usage limit is reached

If the text generation model's provider reports that its usage limit is spent, T3 Code asks the thread's own model for a new thread's title or branch name instead, once. That request carries only the text of your first message, without attachments or linked issue details. This needs the thread to run on a different provider that is ready and enabled for the project. If that provider can't use the thread's exact model for the name, nothing is switched. A temporary rate limit doesn't switch providers, and neither does a limit that Pi, GitHub Copilot or OpenCode 1 reports, because theirs can't be told from one. An ACP Registry agent switches only when it reports the limit with ACP's own quota error.

## Limitations

- **Review guides** always require a coding agent (Codex or Claude), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
