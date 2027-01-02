import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  pendingScopedWritesAtom,
  type ScopedSettingsWriter,
} from "./state/scopedSettingsWriter.ts";
import { storageCleanupRulesHold, storageRetentionConfirmation } from "./storageCleanup.ts";

const withLogAge = (logsAfterDays: number | null): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, logsAfterDays },
});

it("asks only for the environments where an age deletes more", () => {
  const targets = [null, 30, 7, 3].map((days) => ({
    environment: { label: `keeps ${days}` },
    settings: withLogAge(days),
  }));
  const ask = (days: number | null) =>
    storageRetentionConfirmation(targets, "logsAfterDays", days, mSource)?.message;
  expect(ask(7)).toBe("Files older than 7 days are deleted on keeps null, keeps 30.");
  expect(ask(null)).toBeUndefined();
});

it.each([
  { saved: true, holds: true },
  { saved: false, holds: false },
])("waits for a rule being saved, and holds only if it was saved: $saved", async (example) => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("devbox");
  const shown = withLogAge(90);
  let server = withLogAge(7);
  registry.set(pendingScopedWritesAtom, [
    { save: {}, environmentId, patch: { storageCleanup: { logsAfterDays: 90 } } },
  ]);
  const environment = {
    environmentId,
    label: "devbox",
    connection: { phase: "connected" },
    serverConfig: { settings: shown },
  } as unknown as Parameters<ScopedSettingsWriter>[0][number];
  let done = false;
  const result = storageCleanupRulesHold(registry, environment, () => server).then((holds) => {
    done = true;
    return holds;
  });
  await Promise.resolve();
  expect(done).toBe(false);
  if (example.saved) server = shown;
  registry.set(pendingScopedWritesAtom, []);
  expect(await result).toBe(example.holds);
});
