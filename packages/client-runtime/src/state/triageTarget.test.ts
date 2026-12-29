import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createTriageEnvironmentIdsAtom, pickTriageEnvironment } from "./triageTarget.ts";

describe("pickTriageEnvironment", () => {
  it("skips a primary machine whose server lacks triage", () => {
    expect(
      pickTriageEnvironment({
        onScreen: null,
        primary: "old-primary",
        connected: ["old-primary", "new-remote"],
        canTriage: (environmentId) => environmentId === "new-remote",
      }),
    ).toBe("new-remote");
  });

  it("skips a disconnected primary machine with cached triage support", () => {
    expect(
      pickTriageEnvironment({
        onScreen: null,
        primary: "offline-primary",
        connected: ["remote"],
        canTriage: () => true,
      }),
    ).toBe("remote");
  });

  it("skips a machine this client may not start triage on", () => {
    const readOnly = EnvironmentId.make("read-only");
    const allowed = EnvironmentId.make("allowed");
    const canTriage = AtomRegistry.make().get(
      createTriageEnvironmentIdsAtom({
        serverConfigsAtom: Atom.make(
          new Map(
            [readOnly, allowed].map((id) => [
              id,
              { environment: { capabilities: { triage: true } } },
            ]),
          ),
        ),
        permissionAtom: (id) => Atom.make(id === allowed),
      }),
    );
    expect(
      pickTriageEnvironment({
        onScreen: null,
        connected: [readOnly, allowed],
        canTriage: (id) => canTriage.includes(id),
      }),
    ).toBe(allowed);
  });
});
