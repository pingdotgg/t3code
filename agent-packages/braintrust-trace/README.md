# Plana Braintrust `bt trace` setup

Turns on Braintrust's `bt trace` plugins for Claude Code and Codex. `bt` writes and owns each agent's `braintrust.json`.

## One-time host setup

Install the Braintrust CLI (`npm i -g @braintrust/bt`), export `BRAINTRUST_API_KEY` and `BRAINTRUST_PROJECT`, then run either:

```bash
t3 braintrust trace-enable
```

or, on a host without the `t3` CLI:

```bash
node ./agent-packages/braintrust-trace/scripts/setup-bt-trace.mjs --project plana-development
```

The script also takes `--agents claude,codex`, `--disable`, and `--status` (runs `bt trace doctor`).

## Optional APM user lifecycle hook

APM does not run lifecycle hooks from downloaded packages. To re-apply `bt trace` after `apm install` or `apm update`, add a trusted hook to `~/.apm/apm.yml`:

```yaml
lifecycle:
  post-install:
    - type: command
      cwd: /absolute/path/to/t3-plana/agent-packages/braintrust-trace
      bash: node ./scripts/setup-bt-trace.mjs
  post-update:
    - type: command
      cwd: /absolute/path/to/t3-plana/agent-packages/braintrust-trace
      bash: node ./scripts/setup-bt-trace.mjs
```
