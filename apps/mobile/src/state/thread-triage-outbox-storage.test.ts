import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const disk = vi.hoisted(() => ({
  text: null as string | null,
  reads: 0,
  failWrites: false,
}));

vi.mock("expo-file-system", () => ({
  Paths: { document: "documents" },
  File: class {
    get exists() {
      return disk.text !== null;
    }
    async text() {
      disk.reads += 1;
      return disk.text ?? "";
    }
  },
}));
vi.mock("../lib/atomic-file", () => ({
  writeFileAtomically: async (_file: unknown, contents: string) => {
    if (disk.failWrites) throw new Error("disk full");
    disk.text = contents;
  },
}));

import { markLaunchSettled } from "../lib/launchSettled";
import { mobileThreadTriageOutboxStore } from "./thread-triage-outbox-storage";

const entry = (id: string) => ({
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make(`thread-${id}`),
  commandId: CommandId.make(`command-${id}`),
  action: { type: "settle" as const },
  queuedAt: DateTime.makeUnsafe("2026-12-01T12:00:00.000Z"),
  seen: "[]",
});

it.effect("reads the file once and then serves reads and writes from memory", () =>
  Effect.gen(function* () {
    markLaunchSettled();
    disk.text = JSON.stringify({
      entries: [{ ...entry("a"), queuedAt: "2026-12-01T12:00:00.000Z" }],
    });
    const commandIds = mobileThreadTriageOutboxStore
      .update((stored) => stored)
      .pipe(Effect.map((stored) => stored.map((entry) => entry.commandId)));

    expect(yield* commandIds).toEqual(["command-a"]);
    expect(yield* commandIds).toEqual(["command-a"]);
    expect(disk.reads).toBe(1);

    yield* mobileThreadTriageOutboxStore.update((stored) => [...stored, entry("b")]);
    expect(JSON.parse(disk.text!).entries).toHaveLength(2);

    // A write that fails leaves memory as the file still is.
    disk.failWrites = true;
    const failed = yield* Effect.exit(mobileThreadTriageOutboxStore.update(() => []));
    disk.failWrites = false;
    expect(failed._tag).toBe("Failure");
    expect(yield* commandIds).toEqual(["command-a", "command-b"]);
    expect(disk.reads).toBe(1);
  }),
);
