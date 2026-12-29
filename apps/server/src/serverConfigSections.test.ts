import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { makeHeldServerConfigs } from "../../../packages/client-runtime/src/rpc/heldServerConfig.ts";
import { omitHeldConfigSections } from "./serverConfigSections.ts";

const environmentId = EnvironmentId.make("sections-test");
const snapshot = (cwd: string, settings: string) => ({
  version: 1 as const,
  type: "snapshot" as const,
  config: {
    cwd,
    providers: [{ instanceId: "codex" }],
    settings: { value: settings },
    keybindings: [{ key: "mod+k" }],
  } as unknown as ServerConfig,
});

describe("omitHeldConfigSections", () => {
  it("sends each section once across reconnects, and the client restores whole snapshots", () => {
    const held = makeHeldServerConfigs();
    const connect = () => {
      const omit = omitHeldConfigSections(held.digests(environmentId));
      const restore = held.restore(environmentId);
      return (event: ReturnType<typeof snapshot>) => {
        const sent = omit(event);
        assert.deepStrictEqual(restore(sent), event);
        return sent.type === "snapshotSections" ? Object.keys(sent.sections) : null;
      };
    };

    const first = connect();
    assert.sameMembers(first(snapshot("/a", "one"))!, ["providers", "settings", "keybindings"]);
    assert.deepStrictEqual(first(snapshot("/b", "one")), []);

    const second = connect();
    assert.deepStrictEqual(second(snapshot("/b", "two")), ["settings"]);
    assert.deepStrictEqual(second(snapshot("/b", "one")), ["settings"]);
  });
});
