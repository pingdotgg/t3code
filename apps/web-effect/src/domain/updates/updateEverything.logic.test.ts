import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import {
  finishMachineProviders,
  machineProviderFailure,
  resolveUpdateRunMachineStatus,
  type UpdateRunMachine,
} from "./updateEverything.logic.ts";

it("settles provider-only rows on their own and keeps pending server work visible, as apps/web (#57722)", () => {
  const row: UpdateRunMachine = {
    environmentId: EnvironmentId.make("fast"),
    label: "Fast",
    updatesProviders: true,
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
  };
  assert.include(finishMachineProviders(row, null), { result: "done", updatesProviders: false });
  const failure = machineProviderFailure(
    [
      { status: "failed", line: "offline" },
      { status: "updated", driver: ProviderDriverKind.make("codex") },
      { status: "interrupted" },
    ],
    mSource,
  );
  assert.strictEqual(
    machineProviderFailure([{ status: "interrupted" }], mSource),
    "Provider update interrupted",
  );
  assert.include(finishMachineProviders(row, failure), { result: "failed", failure: "offline" });
  const server = {
    environmentId: row.environmentId,
    serverLabel: row.label,
    selfUpdate: "boot-service" as const,
    desktopAppUpdate: false,
    targetVersion: "0.1.12",
  };
  const pending = finishMachineProviders({ ...row, server }, failure);
  assert.strictEqual(resolveUpdateRunMachineStatus(pending, { status: "idle" }), "waiting");
  assert.include(pending, {
    result: null,
    updatesProviders: false,
    providerFailure: "offline",
    server,
  });
});
