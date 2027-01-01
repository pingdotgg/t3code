import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createHelpEnvironmentIdsAtom, pickHelpEnvironment } from "./triageTarget.ts";

describe("pickHelpEnvironment", () => {
  it("skips a primary machine whose server lacks triage", () => {
    expect(
      pickHelpEnvironment({
        onScreen: null,
        primary: "old-primary",
        connected: ["old-primary", "new-remote"],
        eligible: (environmentId) => environmentId === "new-remote",
      }),
    ).toBe("new-remote");
  });

  it("skips a disconnected primary machine with cached triage support", () => {
    expect(
      pickHelpEnvironment({
        onScreen: null,
        primary: "offline-primary",
        connected: ["remote"],
        eligible: () => true,
      }),
    ).toBe("remote");
  });

  it("skips a machine this client may not start triage on", () => {
    const readOnly = EnvironmentId.make("read-only");
    const allowed = EnvironmentId.make("allowed");
    const older = EnvironmentId.make("older");
    const registry = AtomRegistry.make();
    const targets = createHelpEnvironmentIdsAtom({
      serverConfigsAtom: Atom.make(
        new Map(
          [readOnly, older, allowed].map((id) => [
            id,
            {
              scratchWorkspaceRoot: "/scratch",
              environment: { capabilities: { triage: id !== older } },
            },
          ]),
        ),
      ),
      permissionAtom: (id) => Atom.make(id === allowed || id === older),
    });
    expect(registry.get(targets("ask"))).toEqual([older, allowed]);
    const eligible = registry.get(targets("triage"));
    expect(
      pickHelpEnvironment({
        onScreen: null,
        connected: [readOnly, older, allowed],
        eligible: (id) => eligible.includes(id),
      }),
    ).toBe(allowed);
  });
});
