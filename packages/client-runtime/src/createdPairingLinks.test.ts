import type { AuthAccessSnapshot } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  createdPairingLinksAtom,
  forgetEndedPairingLinks,
  rememberCreatedPairingLink,
} from "./createdPairingLinks.ts";

it("keeps a link's code until the link is used or expires, however long its page is closed", () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("mac");
  const at = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
  const expiresAt = "2026-12-01T00:05:00Z";
  const snapshot = (...ids: ReadonlyArray<string>): AuthAccessSnapshot => ({
    clientSessions: [],
    pairingLinks: ids.map((id) => ({
      id,
      scopes: [],
      subject: "one-time-token",
      createdAt: at,
      expiresAt: at,
    })),
  });
  const beforeCreating = snapshot();
  const remember = (id: string) =>
    rememberCreatedPairingLink(
      registry,
      {
        id,
        environmentId,
        credential: `code-${id}`,
        label: undefined,
        scopes: [],
        expiresAt,
        staleSnapshot: beforeCreating,
      },
      300_000,
    );
  const kept = (state: AuthAccessSnapshot | null, now: string) => {
    forgetEndedPairingLinks(registry, () => ({ snapshot: state, serverNowMs: Date.parse(now) }));
    return registry.get(createdPairingLinksAtom).map(({ id }) => id);
  };
  remember("a");
  remember("b");
  expect(kept(beforeCreating, "2026-12-01T00:01:00Z")).toEqual(["a", "b"]);
  expect(kept(snapshot("b"), "2026-12-01T00:02:00Z")).toEqual(["b"]);
  expect(kept(null, "2026-12-01T00:04:00Z")).toEqual(["b"]);
  expect(kept(null, expiresAt)).toEqual([]);
  registry.dispose();
});
