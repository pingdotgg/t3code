import type { AuthAccessSnapshot } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import {
  createdPairingLinksAtom,
  forgetEndedPairingLinks,
  rememberCreatedPairingLink,
} from "./createdPairingLinks.ts";

it("keeps a link's code until the link is used, expires or its environment is removed, however long its page is closed", () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-01T00:00:00Z") });
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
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
  const presentations = Atom.make<ReadonlyMap<EnvironmentId, unknown>>(
    new Map([[environmentId, null]]),
  ).pipe(Atom.keepAlive);
  const beforeCreating = snapshot();
  const accessChanges = Atom.make(
    AsyncResult.success({
      version: 1 as const,
      revision: 1,
      type: "snapshot" as const,
      payload: beforeCreating,
    }),
  );
  const remember = (id: string) =>
    rememberCreatedPairingLink(
      registry,
      { accessChanges: () => accessChanges, presentationsAtom: presentations },
      {
        id,
        environmentId,
        credential: `code-${id}`,
        label: "",
        scopes: [],
        expiresAt: DateTime.makeUnsafe(expiresAt),
        canRead: true,
      },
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

  remember("c");
  registry.set(presentations, new Map());
  expect(registry.get(createdPairingLinksAtom)).toEqual([]);
  registry.dispose();
});
