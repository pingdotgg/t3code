import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { getThreadListOrderedSection } from "@t3tools/client-runtime/state/thread-list";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Atom from "effect/reactivity/Atom";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createPendingThreadOrder } from "../features/threads/threadOrder";
import { makeThreadShellFixture } from "../test-fixtures";
import { appAtomRegistry } from "./atom-registry";
import { beginPendingThreadOrder, getPendingThreadOrder } from "./thread-order";
import { steadyNavigationThreadShellsAtom } from "./threads";

vi.mock("./atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    steadyNavigationThreadShellsAtom: Atom.make([]).pipe(Atom.keepAlive),
  };
});
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentServerConfigsAtom: Atom.make(new Map()).pipe(Atom.keepAlive) };
});
vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return { queuedThreadKeysAtom: Atom.make(new Set<string>()).pipe(Atom.keepAlive) };
});
const shellsAtom = steadyNavigationThreadShellsAtom as Atom.Writable<
  readonly EnvironmentThreadShell[],
  readonly EnvironmentThreadShell[]
>;

function fixture() {
  const rows = ["a", "b"].map((id, index) =>
    makeThreadShellFixture({
      id: ThreadId.make(id),
      environmentId: EnvironmentId.make("env"),
      createdAt: `2026-06-01T0${2 - index}:00:00.000Z`,
    }),
  );
  appAtomRegistry.set(shellsAtom, rows);
  const pending = createPendingThreadOrder({
    section: "active",
    ordered: rows,
    movedId: "env:b",
    direction: "up",
    assignments: [
      { id: "env:b", orderKey: "aa" },
      { id: "env:a", orderKey: "bb" },
    ],
  });
  const start = () => beginPendingThreadOrder(pending);
  const upsert = (id: string, key: string) => {
    const current = appAtomRegistry.get(shellsAtom);
    appAtomRegistry.set(
      shellsAtom,
      current.map((row) => (row.id === id ? { ...row, activeOrderKey: key } : row)),
    );
  };
  return { rows, start, upsert };
}

afterEach(() => appAtomRegistry.reset());

describe("shared mobile pending move", () => {
  it("blocks another pickup after receipts and clears on final canonical upsert", () => {
    const { start, upsert } = fixture();
    const move = start();
    move.complete();
    expect(getPendingThreadOrder()).not.toBeNull();
    upsert("b", "aa");
    expect(getPendingThreadOrder()).not.toBeNull();
    upsert("a", "bb");
    expect(getPendingThreadOrder()).toBeNull();
    expect(move.isPending()).toBe(false);
  });

  it("releases a cancelled move without restoring old canonical keys", () => {
    const { start, upsert } = fixture();
    const move = start();
    upsert("b", "aa");
    move.cancel();
    expect(getPendingThreadOrder()).toBeNull();
    expect(appAtomRegistry.get(shellsAtom)[1]?.activeOrderKey).toBe("aa");
    const next = start();
    move.cancel();
    expect(next.isPending()).toBe(true);
    next.cancel();
  });

  it("holds a move planned on a filtered list beside another environment's rows", () => {
    const { rows } = fixture();
    const hidden = makeThreadShellFixture({
      id: ThreadId.make("hidden"),
      environmentId: EnvironmentId.make("other"),
      createdAt: "2026-06-01T01:30:00.000Z",
    });
    const threads = [rows[0]!, hidden, rows[1]!];
    appAtomRegistry.set(shellsAtom, threads);
    const scope = { environmentId: EnvironmentId.make("env") };
    const ordered = getThreadListOrderedSection({
      ...scope,
      threads,
      section: "active",
      now: "2026-06-02T00:00:00.000Z",
    });
    expect(ordered.map((row) => row.id)).toEqual(["a", "b"]);
    const move = beginPendingThreadOrder(
      createPendingThreadOrder({
        scope,
        section: "active",
        ordered,
        movedId: "env:b",
        direction: "up",
        assignments: [{ id: "env:b", orderKey: "aa" }],
      }),
    );
    expect(move.isPending()).toBe(true);
    move.cancel();
  });
});
