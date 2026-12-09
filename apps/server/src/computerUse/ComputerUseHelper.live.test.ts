import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ServerConfig } from "../config.ts";
import * as ComputerUseHelper from "./ComputerUseHelper.ts";

// Drives a real app, so it runs only with T3CODE_COMPUTER_USE_LIVE=1 after
// `node apps/desktop/scripts/build-computer-use.mjs`, and needs Accessibility for whatever started
// it. It opens and ends its own hidden TextEdit instance; the user's TextEdit is untouched.
class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Decides skipping before any Effect runs.
const live = process.env.T3CODE_COMPUTER_USE_LIVE === "1" && process.platform === "darwin";

interface App {
  readonly bundleId: string | null;
  readonly pid: number | null;
}

interface Status {
  readonly accessibility: boolean;
  readonly frontmost: App | null;
  readonly apps: ReadonlyArray<App>;
  readonly pointer: { readonly x: number; readonly y: number };
}

const TEXT_EDIT = "com.apple.TextEdit";

const textEditPids = (status: Status) =>
  status.apps.flatMap((app) => (app.bundleId === TEXT_EDIT && app.pid !== null ? [app.pid] : []));

const textAreaRef = (tree: string) => /- textArea[^\n]*\[ref=(e\d+)\]/.exec(tree)?.[1];

const textAreaValue = (tree: string) =>
  /- textArea(?: "[^"]*")? value="([^"]*)"/.exec(tree)?.[1] ?? "";

it.live.skipIf(!live)(
  "acting in a hidden app never moves the pointer or changes the frontmost app",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const architecture = yield* HostProcess.Architecture;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const helper = yield* ComputerUseHelper.make.pipe(
        Effect.provideService(HostProcess.Environment, {
          T3CODE_COMPUTER_USE_HELPER: path.resolve(
            import.meta.dirname,
            "../../../../native/computer-use/build",
            architecture,
            "t3-computer-use",
          ),
        }),
      );
      const request = <A>(op: "status" | "resolve" | "snapshot" | "act", params = {}) =>
        helper.request<A>({ operation: "act", op, params });
      const fileSystem = yield* FileSystem.FileSystem;

      const before = yield* request<Status>("status");
      expect(before.accessibility).toBe(true);
      const existing = new Set(textEditPids(before));
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-computer-use-" });
      const file = path.join(directory, "scratch.txt");
      yield* fileSystem.writeFileString(file, "");

      yield* spawner.string(
        ChildProcess.make("/usr/bin/open", ["-n", "-g", "-j", "-a", "TextEdit", file]),
      );
      const pid = yield* request<Status>("status").pipe(
        Effect.map((status) => textEditPids(status).find((candidate) => !existing.has(candidate))),
        Effect.filterOrFail(
          (found): found is number => found !== undefined,
          () => new NotYet({ detail: "The scratch TextEdit has not started yet" }),
        ),
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- A real app launching; nothing to await.
        Effect.retry({ times: 40, schedule: Schedule.spaced("250 millis") }),
      );
      yield* Effect.addFinalizer(() =>
        spawner.string(ChildProcess.make("/bin/kill", ["-KILL", `${pid}`])).pipe(Effect.ignore),
      );

      const tree = () =>
        request<{ readonly tree: string }>("snapshot", { pid }).pipe(
          Effect.map((snapshot) => snapshot.tree),
          Effect.filterOrFail(
            (current) => textAreaRef(current) !== undefined,
            () => new NotYet({ detail: "The scratch document has no text area yet" }),
          ),
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- A real app drawing its first window.
          Effect.retry({ times: 20, schedule: Schedule.spaced("250 millis") }),
        );
      const act = (action: Record<string, unknown>) => request<null>("act", { pid, ...action });

      yield* act({ action: "set_value", ref: textAreaRef(yield* tree()), value: "set by agent" });
      expect(textAreaValue(yield* tree())).toBe("set by agent");
      yield* act({ action: "type", ref: textAreaRef(yield* tree()), text: " and typed" });
      expect(textAreaValue(yield* tree())).toContain("and typed");
      yield* act({ action: "focus", ref: textAreaRef(yield* tree()) });

      // The text area has no press action, so a click needs a point, and a hidden window has none
      // to post to: it fails instead of reaching for the real pointer.
      const click = yield* act({ action: "click", ref: textAreaRef(yield* tree()) }).pipe(
        Effect.flip,
      );
      expect(click.reason).toBe("failed");
      const coordinates = yield* act({ action: "click", x: 10, y: 10 }).pipe(Effect.flip);
      expect(coordinates.reason).toBe("no_screenshot");

      const after = yield* request<Status>("status");
      expect(after.pointer.x).toBe(before.pointer.x);
      expect(after.pointer.y).toBe(before.pointer.y);
      expect(after.frontmost?.pid).toBe(before.frontmost?.pid);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-computer-use-live-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  60_000,
);
