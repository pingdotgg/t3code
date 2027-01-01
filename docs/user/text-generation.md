# Text generation models

T3 Code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

When an agent returns an error while naming a new thread or branch, T3 Code tries Gemini 4 Neon on eligible Antigravity accounts, then the remaining agents in order. These retries use accounts you enabled, added or chose as the default in T3 Code. Each provider instance gets one attempt per name within the time limit. Trying other accounts can use their allowance and delay branch creation.

If the selected agent is unavailable before the first attempt, T3 Code can still start with a built-in default. For automatic naming with the default instructions, backups receive the message text without attachments, fetched issue details or conversation history. If the selected agent is unavailable and there’s no text to send, an attachment-only message or empty fork keeps its original name. Manual title regeneration and custom naming instructions skip this retry list. Dedicated text generators can retry their own API without switching to agents.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (**Add text generator** on mobile; stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. On mobile, **Test** and **Models** are on the generator's own page; pull the list down to refresh it. An enabled generator that fails a request returns an error. Disabling or removing it can select a different provider, including a cloud model. Check the default and any source control or voice overrides before sending private text.

## Limitations

- **Review guides** always require a coding agent (Codex, Claude or Grok Build), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
