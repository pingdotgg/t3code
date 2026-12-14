# Text generation models

T3 Code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Thread title mode

In **Settings → Threads → Thread title mode**, choose how T3 Code names new threads and handles **Regenerate title**. You can override this setting per project.

- **Primary** is the default. It uses only the selected text generation model.
- **Fallback** tries the selected model first. If it hits a usage limit or the request fails, T3 Code can try the thread's current model with its account and options. That request counts toward the thread provider's usage.

T3 Code skips the fallback if both selections use the same model on the same provider instance, even if their options differ. It also skips the fallback if the thread's provider is unavailable or disabled for the project, or if the thread's model can't generate text or has reached its usage limit.

If generation fails, the current title stays in place. Automatic generation shows no error. **Regenerate title** shows the last non-empty line of the provider's error, up to 300 characters, or a generic message if no details are available.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. Disabling or removing a generator falls back to the environment's default text generation model.

## Limitations

- **Review guides** always require a coding agent (Codex or Claude), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
