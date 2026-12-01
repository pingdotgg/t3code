import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSettings from "../serverSettings.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

describe("IssueTrackerRegistry.notesDirectory", () => {
  it.effect("expands a notes folder under ~ to the server's home directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const settings = yield* ServerSettings.ServerSettingsService;
      const folder = IssueTrackerRegistry.notesDirectory(settings, "/state", path);

      yield* settings.updateSettings({ notesDirectory: "~/Notes" });
      expect(yield* folder).toBe(path.join("/home/someone", "Notes"));
      yield* settings.updateSettings({ notesDirectory: "~" });
      expect(yield* folder).toBe("/home/someone");
      yield* settings.updateSettings({ notesDirectory: "/srv/notes" });
      expect(yield* folder).toBe("/srv/notes");
      yield* settings.updateSettings({ notesDirectory: null });
      expect(yield* folder).toBe(path.join("/state", "notes"));
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/someone"),
      Effect.provide(Layer.merge(ServerSettings.layerTest(), NodeServices.layer)),
    ),
  );
});
