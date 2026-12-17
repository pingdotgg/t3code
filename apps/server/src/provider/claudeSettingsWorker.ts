import * as NodeStreamConsumers from "node:stream/consumers";

import { type ResolveSettingsOptions, resolveSettings } from "@anthropic-ai/claude-agent-sdk";

/**
 * Resolves the settings request on stdin with the Claude SDK. The SDK reads every settings file,
 * the managed ones included, synchronously, so it runs in this process and not in the server's.
 */
export async function runClaudeSettingsWorker(): Promise<void> {
  const options = JSON.parse(
    await NodeStreamConsumers.text(process.stdin),
  ) as ResolveSettingsOptions;
  const { effective, sources } = await resolveSettings(options);
  process.stdout.write(JSON.stringify({ effective, sources }));
}
