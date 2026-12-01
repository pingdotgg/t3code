# Local Inference

Install the manifest from this directory. The gateway is a separate Node process on the T3 Code host. Use Node 22 or newer.

```sh
node plugins/local-inference/cli.mjs setup ./local-inference.json workstation
node plugins/local-inference/cli.mjs serve ./local-inference.json
```

Set `T3_LOCAL_INFERENCE_TOKEN` before starting the gateway and keep it in the environment or client secret store. Use a randomly generated token of at least 16 characters. The gateway listens on loopback. Set `T3_LOCAL_INFERENCE_URL=http://127.0.0.1:4049/workstation/v1` on the T3 Code host to identify the endpoint contributed by the manifest. The gateway accepts loopback and private IPv4 inference servers, rejects redirects, and reads upstream keys from the environment variables named in the registry.

`setup` checks common local model server ports. Supply a candidate explicitly if the server uses a different port or private IP. Run `repair <config> <server-id> <candidate-url>` to verify a replacement URL and preserve the server ID and links. Restart the gateway after a registry change. Set `fallback` to another server ID to retry there when the primary is unavailable. Each server has its own FIFO queue and a configurable `concurrency` that defaults to 1.

```json
{
  "port": 4049,
  "servers": [
    {
      "id": "workstation",
      "name": "Studio Workstation",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "concurrency": 1,
      "lowReasoning": true
    }
  ]
}
```

Run `status <config>` to see active and queued requests, recent serving locations, durations, token totals, and whether an endpoint reports cached tokens. The gateway keeps the most recent 100 requests in memory without storing prompts or replies. The watchdog checks streamed text and JSON chat completions for repetition and excessive output.

Run `link <config> <server-id> <driver>` to read the served catalog and get configuration for `pi`, `opencode`, or `codex`:

- For Pi, add the printed environment entries to the provider, set the gateway token as a secret, and pass `--extension /absolute/path/to/plugins/local-inference/pi-extension.mjs` in Pi launch arguments. The extension refreshes the model list when Pi loads it. The printed MCP allowlist registers the three tools in the fork's lean profile.
- For OpenCode, merge the output into `OPENCODE_CONFIG_CONTENT` and set the gateway token as a secret in the provider environment. Regenerate the link when the served model list changes.
- For Codex, enter the printed provider table and default model in the instance's TOML configuration and set the gateway token as a secret. The upstream server must support the Responses API. Regenerate the link to choose from the current catalog.
- For background writing, add a custom OpenAI-compatible text generator in T3 Code with base URL `http://127.0.0.1:4049/workstation/background/v1` and the gateway token as its API key. Choose it for background writing. Requests through this route stay on registry servers. Enable `lowReasoning` when the upstream accepts `reasoning_effort: low`. The plugin leaves explicit reasoning values alone. A disabled custom text generator returns an error for requests already assigned to it. T3 Code still controls model selection for operations assigned to other providers.

The package uses the provider configuration and custom text generator entry points already available on the host. Registry editing and detailed usage are available through the CLI. In T3 Code, enable the plugin and open the environment’s Plugins settings to read the configured model catalog, active and queued requests, and reported cached-token totals. Refresh the panel to fetch current values. This panel requires provider management permission.

For another compatible plugin, declare an `inferenceEndpoints` entry whose `baseUrlEnv` uses the form `T3_<NAME>_INFERENCE_URL`. Configure the matching `T3_<NAME>_INFERENCE_TOKEN` on the host. The URL must point to numeric loopback. T3 reads `/models` under that URL and `/status` at the gateway origin. Disabling the plugin removes the Settings panel and blocks reads through T3 Code. Clients configured to talk directly to the separately operated gateway can still reach it.

## Fork provenance

Behavior adapted from MiaAI-Lab/m3code. The plugin implementation is new code.

| Mod ID                   | Fork source                                                                                                                                                                                                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| local-setup              | [One-step local setup](https://github.com/MiaAI-Lab/m3code/commit/5c75aca8c0195fa3b07a50c762e82741eee6a5e8)                                                                                                                                                                              |
| inference-registry       | [Inference registry](https://github.com/MiaAI-Lab/m3code/commit/05dfbfca1fba1f0f0a6da58f859714d379866708)                                                                                                                                                                                |
| inference-model-sync     | [Pi](https://github.com/MiaAI-Lab/m3code/commit/5a672a83e863b89d4c2b99cb3ed3949e4c34baa5), [OpenCode](https://github.com/MiaAI-Lab/m3code/commit/bf5dc7106f84977ce2fe01f1d805eabc10829db5), [Codex](https://github.com/MiaAI-Lab/m3code/commit/09579e6ad2aa5de6b1b231738e756fbad4de18bb) |
| inference-queue          | [Inference admission and request log](https://github.com/MiaAI-Lab/m3code/commit/b6d4dde6596fc4e2e232ac10b1f8ffc82af248cd)                                                                                                                                                               |
| inference-fallback       | [Availability-only fallback](https://github.com/MiaAI-Lab/m3code/commit/d05285aa20c6335f0bc5558602dbd957b1a4722f)                                                                                                                                                                        |
| local-compute            | [Local compute usage](https://github.com/MiaAI-Lab/m3code/commit/afd98ad4991147766d83292f590e911c97e0cc22)                                                                                                                                                                               |
| inference-watchdog       | [Stream progress and watchdog](https://github.com/MiaAI-Lab/m3code/commit/e4adc41222e2cea111754c31ca2bdbaa05b8f7a5)                                                                                                                                                                      |
| model-serving-location   | [Serving location in model picker](https://github.com/MiaAI-Lab/m3code/commit/7b32f31c75251fa421acda095e81eee1f6c3f7c7)                                                                                                                                                                  |
| inference-repair         | [Find Server](https://github.com/MiaAI-Lab/m3code/blob/b04a1049af3a1d33ac37f7da6d01d90894575278/README.md#local-first)                                                                                                                                                                   |
| prompt-cache-health      | [Prompt cache health data](https://github.com/MiaAI-Lab/m3code/commit/9a36f45e4b17f2e3f26a34d09ce409a05a77a160)                                                                                                                                                                          |
| lean-pi-tools            | [Lean tool registration](https://github.com/MiaAI-Lab/m3code/commit/c259c11becc02ea96c9084b5d63caf51c3c1a761)                                                                                                                                                                            |
| local-background-writing | [Local-only background writing](https://github.com/MiaAI-Lab/m3code/commit/d8254dd171619b2ef40ff932653f5ecdd706c68a)                                                                                                                                                                     |
| local-voice-budget       | [Low reasoning for background writing](https://github.com/MiaAI-Lab/m3code/commit/3bd0e58c0682a7e2484d6db5f875704af36469f0)                                                                                                                                                              |

## Test

```sh
node --test plugins/local-inference/gateway.test.mjs
```
