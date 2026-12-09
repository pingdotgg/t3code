import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ComputerUse from "../../../computerUse/ComputerUse.ts";
import type { ComputerUseHelperRequest } from "../../../computerUse/ComputerUseHelper.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import { makeTreeBaselines } from "../../TreeBaselines.ts";
import { type HelperSnapshot, layerSnapshot, layerStandard } from "./handlers.ts";
import { ComputerSnapshotToolkit, ComputerStandardToolkit } from "./tools.ts";

// Most of a real window stays put between reads; these rows are what a diff leaves out.
const ROWS = Array.from(
  { length: 12 },
  (_, index) => `    - row "Note ${index + 1}" [ref=e${index + 10}]`,
);

const BEFORE = [
  '- window "Notes" [ref=e1]',
  '  - button "New" [ref=e2]',
  '  - textField "Title" [ref=e3]',
  '  - outline "Notes" [ref=e9]',
  ...ROWS,
].join("\n");

const AFTER = [
  '- window "Notes" [ref=e1]',
  '  - button "New" [ref=e2]',
  '  - textField "Title" value="Groceries" focused [ref=e3]',
  '  - sheet "Saved" [ref=e4]',
  '    - button "OK" [ref=e5]',
  '  - outline "Notes" [ref=e9]',
  ...ROWS,
].join("\n");

const NOTES = {
  name: "Notes",
  bundleId: "com.apple.Notes",
  pid: null,
  path: "/System/Applications/Notes.app",
  active: false,
  hidden: false,
};

/** Answers like the helper: Notes starts on request, and an act turns BEFORE into AFTER. */
type Recorded = { readonly op: string; readonly params: ComputerUseHelperRequest["params"] };

const fakeComputerUse = (requests: Array<Recorded>) => {
  let tree = BEFORE;
  const request = <A>(input: ComputerUseHelperRequest) =>
    Effect.sync(() => {
      requests.push({ op: input.op, params: input.params });
      if (input.op === "open") return { ...NOTES, pid: 7 } as A;
      if (input.op === "act") tree = AFTER;
      if (input.op === "act" && input.params?.snapshot === false) return {} as A;
      return {
        window: { title: "Notes", ref: "e1" },
        windows: ["Notes"],
        tree,
      } satisfies HelperSnapshot as A;
    });
  return ComputerUse.ComputerUse.of({
    supported: true,
    setupStatus: Effect.die("unused"),
    status: Effect.die("unused"),
    resolve: () => Effect.succeed(NOTES),
    authorize: () => Effect.succeed("granted" as const),
    request,
    readTree: makeTreeBaselines().read,
    stop: Effect.void,
  });
};

const asThread = (threadId: string) =>
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make(threadId),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["computer"] as const),
    issuedAt: 1,
  });

const toolkits = Effect.gen(function* () {
  const snapshot = yield* ComputerSnapshotToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(layerSnapshot)),
  );
  const standard = yield* ComputerStandardToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
  );
  return {
    read: (input: object) =>
      snapshot.handle("computer_snapshot", { app: "Notes", ...input }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
      ),
    act: (input: object) =>
      standard.handle("computer_act", { app: "Notes", ...input } as never).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
      ),
  };
});

it.effect(
  "each thread gets its own full first read of an app, then only what changed for it",
  () => {
    const requests: Array<Recorded> = [];
    return Effect.gen(function* () {
      const { read, act } = yield* toolkits;
      expect(yield* read({}).pipe(asThread("thread-a"))).toMatchObject({ tree: BEFORE });
      expect(yield* read({}).pipe(asThread("thread-b"))).toMatchObject({ tree: BEFORE });
      // Notes was not running, so the first read started it hidden and waited for a window.
      expect(requests[0]).toEqual({
        op: "open",
        params: { app: NOTES.path, hidden: true, waitForWindow: true },
      });

      const acted = yield* act({
        actions: [
          { action: "set_value", ref: "e3", value: "Groceries" },
          { action: "press", key: "cmd+s" },
        ],
      }).pipe(asThread("thread-a"));
      expect(acted).toEqual({
        app: "Notes",
        window: "Notes",
        tree: [
          "Changes since your last read (- removed, + added, ~ changed; other refs still hold):",
          '~ textField "Title" value="Groceries" focused [ref=e3]',
          '+ sheet "Saved" [ref=e4]',
          '+   button "OK" [ref=e5]',
        ].join("\n"),
      });
      const batch = requests.find((request) => request.op === "act")?.params;
      expect(batch?.actions).toEqual([
        { action: "set_value", ref: "e3", value: "Groceries" },
        { action: "press", key: "cmd+s" },
      ]);
      expect(batch?.snapshot).toBe(true);

      expect(yield* read({}).pipe(asThread("thread-a"))).toMatchObject({
        tree: "No change since your last read.",
      });
      // Thread B last saw BEFORE, so it gets the same changes on its own read.
      expect((yield* read({}).pipe(asThread("thread-b"))) as { tree: string }).toMatchObject({
        tree: expect.stringContaining('+ sheet "Saved" [ref=e4]'),
      });
      expect(yield* read({ full: true }).pipe(asThread("thread-b"))).toMatchObject({
        tree: AFTER,
      });
      expect(
        yield* act({ actions: [{ action: "focus", ref: "e2" }], snapshot: false }).pipe(
          asThread("thread-b"),
        ),
      ).toEqual({ app: "Notes" });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ComputerUse.ComputerUse, fakeComputerUse(requests)),
          liveThreadsLayer,
        ),
      ),
    );
  },
);
