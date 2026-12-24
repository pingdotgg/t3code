# Text generation models

AgentVela uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (**Add text generator** on mobile; stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. On mobile, **Test** and **Models** are on the generator's own page; pull the list down to refresh it. Thread titles and writing tasks fall back to the environment's default text generation model if you disable or remove their generator.

## Translate a chat reply

In the desktop app, open **Settings → Translation**. The desktop app uses its local translation settings for every chat, including chats on remote environments. If you previously configured translation on this computer, those settings still apply. If you configured it only on a remote environment, enter your settings here. Choose a model from an enabled text generator, or select **Connect translation API** to add one. For DeepSeek, choose **Custom (OpenAI-compatible)** and enter your API base URL and key. The default prompt translates English to Simplified Chinese. Edit the prompt or default language here. The prompt can use `{targetLanguage}` for the language chosen in the popup.

Turn on **Google Translate** to have Google translate the reply. Enter an API key from a Google Cloud project with billing and the Cloud Translation API enabled. The local server sends the passage to the Basic v2 API, which detects the source language. The default target is Simplified Chinese. For another language, enter a code such as `en`, `ja`, or `zh-TW`. Turn Google Translate off to use your saved model and prompt again. [Cloud Translation](https://cloud.google.com/translate) · [API setup](https://cloud.google.com/translate/docs/setup) · [Google translation disclaimer](https://cloud.google.com/translate/attribution#disclaimer)

Select text in an assistant reply and click **Translate**, even while the reply is streaming. To translate a completed reply, click **Translate entire reply** beneath it. Only the selected passage or that reply's body goes to the configured model, and model translations stream into the popup as they generate. The original stays in the chat. Translation requires a connection to the source environment, permission to read chats and operate models there, and a policy that allows translation. Shared guest links have no translation controls.

In the popup, enter another target language and click **Translate** to use it once. Reopening the same passage in the same thread can reuse the translation for up to 30 minutes. **Retranslate** requests a fresh result and keeps the previous one visible if the request fails. Refreshing the page clears the cache.

## Limitations

- **Review guides** always require a coding agent (Codex or Claude), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
