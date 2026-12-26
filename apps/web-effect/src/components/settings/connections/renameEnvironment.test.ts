import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { assert, describe, it } from "@effect/vitest";

import { messagesFor } from "../../../i18n/messages.ts";
import { canSaveRename, renameBlocked, type RenameTarget } from "./renameEnvironment.ts";

const m = messagesFor("en");
const target: RenameTarget = {
  label: "Office Mac",
  connected: true,
  renamable: true,
  grants: { authenticated: true, scopes: [AuthSettingsWriteScope], failed: false },
};

describe("rename environment, as apps/web (#49799)", () => {
  it("saves an empty name, which gives the environment its machine's name", () => {
    assert.isTrue(canSaveRename("", target, m));
    assert.isFalse(canSaveRename(null, target, m));
    assert.isFalse(canSaveRename("x".repeat(65), target, m));
  });

  it("says why it cannot rename", () => {
    assert.strictEqual(
      renameBlocked({ ...target, connected: false }, m),
      "Connect to this environment to rename it.",
    );
    assert.strictEqual(
      renameBlocked({ ...target, renamable: false }, m),
      "Update T3 Code on this environment to rename it.",
    );
    assert.strictEqual(
      renameBlocked({ ...target, grants: { authenticated: true, scopes: [], failed: false } }, m),
      "Your session on this environment cannot change its settings.",
    );
    assert.isFalse(canSaveRename("Studio", { ...target, renamable: false }, m));
  });
});
