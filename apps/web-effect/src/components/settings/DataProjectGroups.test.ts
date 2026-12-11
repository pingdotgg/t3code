import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { loadLocale } from "../../i18n/messages.ts";
import { buildDataProjectGroups } from "./DataProjectGroups.ts";

it.effect("a scratch project reset to its default name shows it translated", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("local");
    const groups = () =>
      buildDataProjectGroups({
        projects: [
          {
            id: ProjectId.make("scratch"),
            environmentId,
            title: "No project",
            workspaceRoot: "/home/me/.t3/scratch",
            repositoryName: null,
            faviconPath: null,
            projectIcon: null,
            pinned: false,
            archived: false,
            autoPull: false,
            defaultThreadEnvMode: null,
            defaultModelSelection: null,
            scripts: [],
            trackedFolders: [],
          },
        ],
        items: [],
        settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
        defaultEnvironmentId: environmentId,
        defaultEnvironmentLabel: null,
      }).map((group) => group.displayName);
    assert.isTrue(yield* loadLocale("de"));
    assert.deepStrictEqual(groups(), ["Kein Projekt"]);
  }).pipe(Effect.ensuring(loadLocale("en"))),
);
