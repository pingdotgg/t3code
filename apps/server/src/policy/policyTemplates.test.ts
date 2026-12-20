import { assert, it } from "@effect/vitest";
import {
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
} from "@t3tools/shared/managedPolicyFile";

import { windowsAdml, windowsAdmx } from "./policyTemplates.ts";

it("gives every registry value the Windows reader accepts a Group Policy control", () => {
  const admx = windowsAdmx();
  for (const name of Object.keys(WINDOWS_POLICY_VALUES)) {
    assert.include(admx, `valueName="${name}"`);
  }
  for (const key of Object.keys(WINDOWS_POLICY_LISTS)) {
    assert.include(admx, `key="SOFTWARE\\Policies\\T3Tools\\T3Code\\${key}"`);
  }
  for (const name of Object.keys(WINDOWS_POLICY_GROUPS)) {
    assert.include(admx, `valueName="${name}"`);
  }
});

// Shipped Group Policy registry keys: renaming or removing one breaks deployed GPOs.
it("keeps shipped Windows Group Policy registry names intact", () => {
  assert.includeMembers(Object.keys(WINDOWS_POLICY_VALUES), [
    "Organization",
    "SupportUrl",
    "Settings",
    "MaxRuntimeMode",
    "Connect",
    "WebhookTasks",
    "Telemetry",
    "BrowserCookieImport",
    "PreviewTunnel",
    "WorktreeLayoutCommands",
    "LinkedEnvironments",
    "ProviderInstances",
    "UpdatesMode",
    "UpdatesFeedUrl",
    "AllowNightly",
  ]);
  assert.includeMembers(Object.keys(WINDOWS_POLICY_LISTS), ["Clients", "AllowedDrivers"]);
  assert.includeMembers(Object.keys(WINDOWS_POLICY_GROUPS), [
    "Clients",
    "AllowedDrivers",
    "Updates",
  ]);
});

it("uses valid matching Group Policy string ids while preserving enum registry values", () => {
  const admx = windowsAdmx();
  const adml = windowsAdml();
  const stringIdPattern = /^[A-Za-z0-9_]+$/;
  const referencedIds = [...admx.matchAll(/\$\(string\.([^)]+)\)/g)].map((match) => match[1] ?? "");
  const definedIds = [...adml.matchAll(/<string id="([^"]+)">/g)].map((match) => match[1] ?? "");

  assert.isNotEmpty(referencedIds);
  assert.strictEqual(
    new Set(definedIds).size,
    definedIds.length,
    "ADML stringTable contains duplicate string ids",
  );
  for (const id of [...referencedIds, ...definedIds]) {
    assert.match(id, stringIdPattern);
  }
  assert.deepStrictEqual(new Set(referencedIds), new Set(definedIds));
  for (const value of ["approval-required", "auto-accept-edits", "full-access"]) {
    assert.include(admx, `<value><string>${value}</string></value>`);
  }
});
