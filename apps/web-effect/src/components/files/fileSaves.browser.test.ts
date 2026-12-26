import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as FilesApi from "../../services/FilesApi.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { FileSaves } from "./fileSaves.ts";

const target = { environmentId: LOCAL_ENVIRONMENT_ID, cwd: "/repo", relativePath: "README.md" };

const readme = Effect.flatMap(FilesApi.FilesApi, (files) =>
  files.readFile({ cwd: "/repo", relativePath: "README.md" }),
).pipe(Effect.map((file) => file.contents));

/** Whether leaving the page now would ask first. */
const leave = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

it.effect(
  "leaving the page writes typed text now and asks while it is not saved, as apps/web (#65048)",
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const saves = Context.get(yield* Layer.buildWithScope(FileSaves.layer, scope), FileSaves);

      yield* saves.change(target, "# One\n", "# Readme\n");
      // The write starts now, not after the debounce, and the page asks until it lands.
      expect(leave()).toBe(true);
      expect(yield* readme).toBe("# One\n");
      expect(leave()).toBe(false);

      // An edit taken back is the text the file already holds.
      yield* saves.change(target, "# Two\n", "# One\n");
      yield* saves.change(target, "# One\n", "# One\n");
      expect(leave()).toBe(false);
      yield* Scope.close(scope, Exit.void);
    }).pipe(
      Effect.provide(
        makeBrowserApp({ primary: { workspace: { files: { "README.md": "# Readme\n" } } } }),
      ),
    ),
);
