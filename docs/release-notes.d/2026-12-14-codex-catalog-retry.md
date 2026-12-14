## 2026-12-14 — Codex retries a ChatGPT model list that did not load

- A Codex turn on a shared ChatGPT account no longer fails at once with "Could not load your ChatGPT models. Check your connection and retry." when the connection drops, the request times out, or ChatGPT is busy or rate limiting. The turn retries like other session-open failures that pass. An Auto turn still moves to another provider first, and now retries Codex when no other provider is available.
- A model list ChatGPT refuses for another reason, or one this version cannot read, still stops the turn. Server traces now record what ChatGPT answered.
