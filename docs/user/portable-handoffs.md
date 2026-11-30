# Context in portable handoffs

When you switch providers mid-thread, continue after a portable restart, or fork a thread the provider cannot resume natively, T3 Code transfers a budgeted selection of conversation history to the new provider session.

## Discuss first, then switch to a coding agent

1. In the composer, select the current model name. Select **Antigravity** and a Gemini model for discussion, or **Codex** and a model available through your ChatGPT sign-in.
2. Choose **Supervised** in [Permissions](./permission-modes.md) for approval before commands and edits. Ask for a plan or explanation and say to leave files untouched.
3. When ready to implement, open the model picker again and choose **Codex**, **Antigravity**, or **Muse Code**. Send the implementation request from the composer to apply the new model. Include any constraints that matter and reattach needed files. If the thread restricts provider switching, copy the plan into a new thread with the coding provider.

**Send selection** on a native interactive reply sends to the thread's active provider. Use **Copy checklist** and send from the composer if you also want to change the provider.

To discuss in the **ChatGPT** web app and have it direct T3 coding threads, use [Outside agents](./outside-agents.md) with T3 Connect and grant **Supervised** access. Gemini models are available inside T3 through [Antigravity](./providers-antigravity.md). If you prefer the Gemini web app, copy the plan and any constraints into your coding thread in T3. The T3 setup wizard currently has no working Gemini connection.

## What transfers

- Short conversations transfer intact.
- Longer conversations prioritize the original request, recent user/assistant turns (including partial work from interrupted turns), and key activity like command outcomes.
- Your new prompt is never shortened to make history fit.
- Codex receives historical messages directly when supported; other providers receive attributed conversation context.
- Reasoning traces, raw tool-call state, and attachments are not copied.
- Omitted history is referenced so the agent can retrieve saved messages on demand using T3 Code's thread-reading tool. Still, repeat any critical constraint in your next message if you want to be sure.

## Context limits and configuration

If the target session doesn't have enough context room, T3 Code automatically starts a fresh provider session with a bounded history selection and sends your request—no manual `/compact` needed. If your request and attachments alone exceed the model's window, shorten the message or choose a larger-context model.

- **History budget**: Operators can set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` (default `16000`, range `1024`–`64000`) to adjust the initial history allowance. Imported history has a separate 64,000-byte ceiling.
- **Fallback estimates**: When a model doesn't report capacity, T3 Code assumes a 128,000-token window, reserves at least 16,000 tokens (or 25%) for instructions/tools/work, and conservatively estimates 1 token per UTF-8 byte, 8,192 tokens per image, and 4,096 tokens per other attachment.
- Running background work stays intact during recovery—let it finish or stop it before retrying a handoff.
