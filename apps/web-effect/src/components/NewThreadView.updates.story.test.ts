import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RepositoryIdentity,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Story } from "effect/ui/testing";

import { I18n } from "../i18n/I18n.ts";
import type { ProjectItem } from "../model.ts";
import { DraftId } from "../routes.ts";
import * as ServerConfigFixtures from "../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { draftAutoUpdateEnvironments, NewThreadViewNoDeps } from "./NewThreadView.ts";
import { SidebarClock } from "./sidebar/sidebarClock.ts";

const remoteEnvironmentId = EnvironmentId.make("remote");
const codex = ProviderInstanceId.make("codex");
const sameRepository = Schema.decodeSync(RepositoryIdentity)({
  canonicalKey: "github.com/t3tools/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:t3tools/app.git",
  },
});
const project = (id: string, environmentId: EnvironmentId, workspaceRoot: string): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId,
  title: id,
  workspaceRoot,
  defaultProvider: codex,
  defaultModel: "gpt-5",
  repositoryIdentity: sameRepository,
});
const twoMachines = {
  projects: [
    project("app", memoryEnvironmentId, "/workspace/app"),
    project("remote-app", remoteEnvironmentId, "/srv/app"),
  ],
  primaryEnvironmentId: memoryEnvironmentId,
  modelOptions: [],
  environments: [
    { environmentId: memoryEnvironmentId, label: "Local" },
    { environmentId: remoteEnvironmentId, label: "Build box" },
  ],
  initialProject: { environmentId: memoryEnvironmentId, projectId: ProjectId.make("app") },
};

const story = (loadBalancingEnabled: boolean) =>
  Effect.gen(function* () {
    const s = yield* Story.make(NewThreadViewNoDeps, twoMachines);
    s.given((model) => ({ ...model, draftId: DraftId.make("draft-1") }))
      .shared(I18n, { locale: "en" })
      .shared(SidebarClock, "2026-11-26T06:00:00.000Z")
      .loaded("clientSettings", { ...DEFAULT_CLIENT_SETTINGS, loadBalancingEnabled })
      .loaded("config", ServerConfigFixtures.serverConfig({}))
      .keepPending("catalog")
      .keepPending("repositories")
      .keepPending("status");
    return s;
  });

it.effect(
  "while load balancing picks the machine, the composer's update notice covers the project",
  () =>
    Effect.gen(function* () {
      const s = yield* story(true);
      assert.deepStrictEqual(draftAutoUpdateEnvironments(s.model, twoMachines, s.queries), {
        autoBalanceUpdateEnvironments: [memoryEnvironmentId, remoteEnvironmentId],
      });
    }),
);

it.effect("without load balancing the composer leaves updates to the sidebar, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* story(false);
    assert.deepStrictEqual(draftAutoUpdateEnvironments(s.model, twoMachines, s.queries), {});
  }),
);
