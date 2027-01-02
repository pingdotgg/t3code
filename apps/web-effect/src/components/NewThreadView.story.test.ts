import { scopedProjectKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { type ServerConfig as ServerConfigValue } from "@t3tools/contracts/server";
import { VcsStatusResult } from "@t3tools/contracts/git";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import type * as Steps from "effect/ui/testing/Steps";
import * as Story from "effect/ui/testing/Story";
import { vi } from "vite-plus/test";

import { type ComposerCatalog, LaunchThreadInput } from "../domain/composer/composerSchemas.ts";
import { I18n } from "../i18n/I18n.ts";
import type { WorktreeRepositories } from "../queries/LiveWorktreeRepositories.ts";
import { SaveStickyModel } from "./composer/stickyModel.ts";
import type { ProjectItem } from "../model.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { DraftId } from "../routes.ts";
import { RightPanelStore, TerminalStore } from "./app/appCommands.ts";
import { emptyStore, withRightPanelOpen } from "./app/appState.ts";
import { LinkResolution, ResolveChangeRequestLink } from "./panel/openChangeRequest.ts";
import { PanelAsk } from "./panel/panelRequest.ts";
import type { DraftRef } from "../services/ComposerApi.ts";
import {
  ApproveWorktreeLayout,
  CheckMachines,
  CheckWorktreeLayout,
  LaunchThreads,
  LinkCheckoutPullRequest,
  LoadMoreDraftRefs,
  MintDraftThread,
  NewThreadEvents,
  NewThreadMessage,
  NewThreadViewNoDeps,
  ReadDraftAttachments,
  RefreshWorktreeRepositories,
  RememberWorktreeChoice,
  machinesReadingEveryThread,
} from "./NewThreadView.ts";
import { ProjectFileCopies } from "./newThread/AddProjectToMachineDialog.ts";
import { draftNotSentToastId } from "./newThread/draftSession.ts";
import { AppClock } from "../lib/appClock.ts";
import { Toast } from "../ui/index.ts";

const RESETS_AT = "2026-11-26T05:00:00.000Z";
const BEFORE_RESET = "2026-11-26T04:00:00.000Z";
const AFTER_RESET = "2026-11-26T06:00:00.000Z";
const remoteEnvironmentId = EnvironmentId.make("remote");

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const project = (id: string, workspaceRoot: string): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId: LOCAL_ENVIRONMENT_ID,
  title: id,
  workspaceRoot,
  defaultProvider: codex,
  defaultModel: "gpt-5",
});

const CHECKED_AT = "2026-11-01T00:00:00.000Z";

const config = (fields: {
  readonly scratchWorkspaceRoot?: string;
  readonly codexExhaustedUntil?: string;
  readonly defaultRuntimeMode?: "approval-required";
}): ServerConfigValue =>
  serverConfig({
    ...(fields.scratchWorkspaceRoot === undefined
      ? {}
      : { scratchWorkspaceRoot: fields.scratchWorkspaceRoot }),
    settings: {
      fallbackModelSelection: { instanceId: claude, model: "haiku" },
      ...(fields.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: fields.defaultRuntimeMode }),
    },
    providers: [
      {
        instanceId: codex,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: "1.0.0",
        checkedAt: CHECKED_AT,
        models: [
          { slug: "gpt-5", name: "GPT-5", isDefault: true, isCustom: false, capabilities: null },
        ],
        ...(fields.codexExhaustedUntil === undefined
          ? {}
          : {
              usageLimits: {
                checkedAt: CHECKED_AT,
                windows: [
                  {
                    id: "primary",
                    kind: "session",
                    label: "Session",
                    usedPercent: 100,
                    resetsAt: fields.codexExhaustedUntil,
                  },
                ],
              },
            }),
      },
      {
        instanceId: claude,
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: "1.0.0",
        checkedAt: CHECKED_AT,
        models: [
          { slug: "haiku", name: "Haiku", isDefault: true, isCustom: false, capabilities: null },
        ],
      },
    ],
  });

const catalog = (multipleModelsSupported: boolean): ComposerCatalog => ({
  providers: [],
  freshContextSupported: true,
  fileAttachmentMaxBytes: 50 * 1024 * 1024,
  multipleModelsSupported,
  environmentId: LOCAL_ENVIRONMENT_ID,
  serverVersion: null,
});

const modelOptions = [
  {
    provider: claude,
    providerLabel: "Claude",
    model: "haiku",
    modelLabel: "Haiku",
  },
  { provider: codex, providerLabel: "Codex", model: "gpt-5", modelLabel: "GPT-5" },
];

const props = {
  projects: [project("scratch", "/scratch"), project("app", "/workspace/app")],
  primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
  modelOptions,
};

const NO_REPOSITORIES = { choices: [], tracksGitRepositories: false };

const ref = (name: string, fields: Partial<DraftRef> = {}): DraftRef => ({
  name,
  current: false,
  isRemote: false,
  isDefault: false,
  worktreePath: null,
  ...fields,
});

const appRefs = NewThreadMessage.LoadedRefs({
  cwd: "/workspace/app",
  query: "",
  refs: [
    ref("main", { current: true, isDefault: true }),
    ref("origin/main", { isRemote: true }),
    ref("feature", { worktreePath: "/worktrees/feature" }),
  ],
  nextCursor: null,
  totalCount: null,
});

/** The project checkout's git status: on `refName`, or a plain folder. */
const decodeStatus = Schema.decodeSync(VcsStatusResult);
const checkoutStatus = (refName: string | null, isRepo = true) =>
  decodeStatus({
    isRepo,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName,
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  });
const plainFolder = checkoutStatus(null, false);
const onMain = checkoutStatus("main");

const submitted = NewThreadMessage.SubmittedComposerPrompt({
  text: "Ship it",
  attachments: [],
  modelOptions: [],
  extraModelOptions: {},
  threadMentions: [],
  background: false,
});

/** The threads the pending launch starts, as `provider/model` in `project`. */
const isLaunch = Schema.is(
  Schema.Struct({
    inputs: Schema.Array(LaunchThreadInput),
    threadId: Schema.NullOr(Schema.String),
  }),
);
const launchedInputs = (s: {
  readonly pending: ReadonlyArray<Steps.Pending<NewThreadMessage>>;
}) => {
  const args = s.pending[0]?.command.args;
  return isLaunch(args) ? args.inputs : [];
};
const launched = (s: { readonly pending: ReadonlyArray<Steps.Pending<NewThreadMessage>> }) => {
  const args = s.pending[0]?.command.args;
  assert.isTrue(isLaunch(args));
  const inputs = isLaunch(args) ? args.inputs : [];
  return inputs.map((input) => `${input.provider}/${input.model} in ${input.projectId}`);
};
const launchedRuntimeModes = (s: {
  readonly pending: ReadonlyArray<Steps.Pending<NewThreadMessage>>;
}) => {
  const args = s.pending[0]?.command.args;
  return isLaunch(args) ? args.inputs.map((input) => input.runtimeMode) : [];
};

/** The same repository on this machine and on the remote one. */
const sameRepository = Schema.decodeSync(RepositoryIdentity)({
  canonicalKey: "github.com/t3tools/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:t3tools/app.git",
  },
});

describe("NewThreadView", () => {
  it.effect("leaves the environment's scratch folder out of the projects it opens", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, props);
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({ scratchWorkspaceRoot: "/scratch" }))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("a group draft's thread starts in the group, as apps/web (#51000)", () =>
    Effect.gen(function* () {
      const group = { id: "g1", name: "Launch" };
      const s = yield* Story.make(NewThreadViewNoDeps, { ...props, initialGroup: group });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(
        launchedInputs(s).map((input) => input.group),
        [group],
      );
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      // Its project picker's Add project carries the group to the added project's thread.
      s.send(NewThreadMessage.PressedAddProject()).emitted(
        NewThreadEvents.RequestedAddProject({ group }),
      );
    }),
  );

  it.effect(
    "a draft holding plan mode still starts its thread in the default mode, as apps/web",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(NewThreadViewNoDeps, props);
        s.shared(I18n, { locale: "en" })
          .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
          .shared(AppClock, AFTER_RESET)
          .loaded("catalog", catalog(false))
          .loaded("config", config({}))
          .loaded("projectFile", null)
          .loaded("repositories", NO_REPOSITORIES)
          .loaded("status", plainFolder)
          .send(NewThreadMessage.SelectedComposerInteractionMode({ interactionMode: "plan" }))
          .send(submitted)
          .expectExact(LaunchThreads);
        assert.deepStrictEqual(
          launchedInputs(s).map((input) => input.interactionMode),
          ["default"],
        );
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
  );

  it.effect("a draft whose thread id is taken starts a fresh thread (#49292)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, props);
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(submitted)
        .expectExact(LaunchThreads)
        .resolve(
          LaunchThreads,
          NewThreadMessage.FailedLaunchThread({ message: "taken", threadIdTaken: true }),
        )
        .expectExact(MintDraftThread)
        .resolve(
          MintDraftThread,
          NewThreadMessage.MintedDraftThread({ threadId: ThreadId.make("thread-fresh") }),
        );
      assert.strictEqual(s.model.draftThreadId, ThreadId.make("thread-fresh"));
    }),
  );

  it.effect(
    "starts on the project's default until its usage window resets, by the shared clock",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(NewThreadViewNoDeps, {
          ...props,
          projects: [project("app", "/workspace/app")],
        });
        s.shared(I18n, { locale: "en" })
          .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
          .shared(AppClock, BEFORE_RESET)
          .loaded("catalog", catalog(false))
          .loaded("config", config({ codexExhaustedUntil: RESETS_AT }))
          .loaded("projectFile", null)
          .loaded("repositories", NO_REPOSITORIES)
          .loaded("status", plainFolder)
          .send(submitted)
          .expectExact(LaunchThreads);
        // Codex is out of usage: the server's fallback stands in.
        assert.deepStrictEqual(launched(s), ["claudeAgent/haiku in app"]);
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));

        s.shared(AppClock, AFTER_RESET).send(submitted).expectExact(LaunchThreads);
        assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app"]);
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
  );

  it.effect("starts extra models only where the environment supports several", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("config", config({}))
        .loaded("catalog", catalog(true))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(NewThreadMessage.ToggledComposerModel({ provider: claude, model: "haiku" }))
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app", "claudeAgent/haiku in app"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));

      s.loaded("catalog", catalog(false)).send(submitted).expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("each extra model starts with the effort chosen for it, as apps/web (#65166)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      const high = [{ id: "effort", value: "high" }];
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("config", config({}))
        .loaded("catalog", catalog(true))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(NewThreadMessage.ToggledComposerModel({ provider: claude, model: "haiku" }))
        .send(
          NewThreadMessage.SubmittedComposerPrompt({
            ...submitted,
            extraModelOptions: { "claudeAgent::haiku": high },
          }),
        )
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(
        launchedInputs(s).map((input) => input.modelOptions),
        [[], high],
      );
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect(
    "a New worktree send with no base branch waits for one instead of running locally",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(NewThreadViewNoDeps, {
          ...props,
          projects: [project("app", "/workspace/app")],
        });
        s.shared(I18n, { locale: "en" })
          .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
          .shared(AppClock, AFTER_RESET)
          .loaded("catalog", catalog(false))
          .loaded("config", config({}))
          .loaded("projectFile", null)
          .loaded("repositories", NO_REPOSITORIES)
          // A detached HEAD: a repository with no current branch.
          .loaded("status", checkoutStatus(null))
          .send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
          .send(submitted)
          .expectNone()
          // No default or current ref among those listed.
          .send(
            NewThreadMessage.LoadedRefs({
              cwd: "/workspace/app",
              query: "",
              refs: [ref("feature")],
              nextCursor: null,
              totalCount: null,
            }),
          )
          .subscription(
            `held-send:${JSON.stringify(`${LOCAL_ENVIRONMENT_ID}:app`)}`,
            NewThreadMessage.LoadedHeldSendMachine(),
          )
          .expectNone();
        assert.strictEqual(
          s.model.error,
          "Select a base branch before sending in New worktree mode.",
        );
      }),
  );

  it.effect("offers another environment's models from its own config", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        // The primary's models, which a remote draft doesn't offer.
        modelOptions: [],
        projects: [{ ...project("remote-app", "/srv/app"), environmentId: remoteEnvironmentId }],
        initialProject: {
          environmentId: remoteEnvironmentId,
          projectId: ProjectId.make("remote-app"),
        },
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(NewThreadMessage.SelectedComposerModel({ provider: claude, model: "haiku" }))
        .expectExact(SaveStickyModel)
        .resolve(SaveStickyModel, Component.noop)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["claudeAgent/haiku in remote-app"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("starts on the model last picked anywhere unless the project names one", () =>
    Effect.gen(function* () {
      const plain = { ...project("plain", "/workspace/plain"), defaultModel: "" };
      const s = yield* Story.make(NewThreadViewNoDeps, { ...props, projects: [plain] });
      s.given((model) => ({ ...model, stickyModel: { provider: claude, model: "haiku" } }))
        .shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("config", config({}))
        .loaded("catalog", catalog(false))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["claudeAgent/haiku in plain"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));

      const named = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      named
        .given((model) => ({ ...model, stickyModel: { provider: claude, model: "haiku" } }))
        .shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("config", config({}))
        .loaded("catalog", catalog(false))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(named), ["codex/gpt-5 in app"]);
      named.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("a draft leaves a provider that broke for an available one, as apps/web", () =>
    Effect.gen(function* () {
      const base = config({});
      // Codex can no longer start here, and Claude still runs, if limited.
      const broken: ServerConfigValue = {
        ...base,
        providers: base.providers.map((provider) =>
          provider.instanceId === codex
            ? {
                ...provider,
                enabled: false,
                installed: false,
                status: "error",
                availability: "unavailable",
              }
            : { ...provider, status: "warning", message: "Limited" },
        ),
      };
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("config", broken)
        .loaded("catalog", catalog(false))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["claudeAgent/haiku in app"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect(
    "with no last used project, starts in the first of apps/web's manual project order",
    () =>
      Effect.gen(function* () {
        const second = project("second", "/workspace/second");
        // apps/web's UI state, the only storage here; the store reads it when the draft opens.
        const saved = new Map([
          [
            "t3code:ui-state:v1",
            JSON.stringify({ projectOrder: [derivePhysicalProjectKey(second)] }),
          ],
        ]);
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.stubGlobal("window", {
              localStorage: {
                get length() {
                  return saved.size;
                },
                key: (index: number) => [...saved.keys()][index] ?? null,
                getItem: (key: string) => saved.get(key) ?? null,
                setItem: (key: string, value: string) => void saved.set(key, value),
                removeItem: (key: string) => void saved.delete(key),
              },
            }),
          ),
          () => Effect.sync(() => vi.unstubAllGlobals()),
        );
        const s = yield* Story.make(NewThreadViewNoDeps, {
          ...props,
          projects: [project("app", "/workspace/app"), second],
        });
        s.shared(I18n, { locale: "en" })
          .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
          .shared(AppClock, AFTER_RESET)
          .loaded("catalog", catalog(false))
          .loaded("config", config({}))
          .loaded("projectFile", null)
          .loaded("repositories", NO_REPOSITORIES)
          .loaded("status", plainFolder)
          .send(submitted)
          .expectExact(LaunchThreads);
        assert.deepStrictEqual(launched(s), ["codex/gpt-5 in second"]);
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }).pipe(Effect.scoped),
  );

  it.effect("asks for a project when the draft's project is no longer listed", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        initialProject: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("gone") },
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .send(submitted)
        .expectNone();
      assert.strictEqual(s.model.error, "Choose a project above to start a thread");
    }),
  );

  it.effect("starts on the project's default permissions until others are picked", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({ defaultRuntimeMode: "approval-required" }))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launchedRuntimeModes(s), ["approval-required"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));

      s.send(NewThreadMessage.SelectedComposerRuntimeMode({ runtimeMode: "auto" }))
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launchedRuntimeModes(s), ["auto"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("moving to another machine keeps the repository, on that machine's copy", () =>
    Effect.gen(function* () {
      const extraModels = [{ provider: ProviderInstanceId.make("codex"), model: "gpt-5-mini" }];
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [
          project("other", "/workspace/other"),
          { ...project("app", "/workspace/app"), repositoryIdentity: sameRepository },
          {
            ...project("remote-app", "/srv/app"),
            environmentId: remoteEnvironmentId,
            repositoryIdentity: sameRepository,
          },
        ],
        environments: [
          { environmentId: LOCAL_ENVIRONMENT_ID, label: "Local" },
          { environmentId: remoteEnvironmentId, label: "Build box" },
        ],
        initialProject: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("app") },
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder);
      s.given({ ...s.model, extraModels })
        .send(NewThreadMessage.SelectedEnvironment({ environmentId: remoteEnvironmentId }))
        .keepPending("catalog")
        .keepPending("config")
        .keepPending("repositories")
        .keepPending("status");
      assert.deepStrictEqual(
        [s.model.selectedEnvironmentId, s.model.selectedProjectId],
        [remoteEnvironmentId, ProjectId.make("remote-app")],
      );
      // apps/web: the draft's multiple-model selections go with it.
      assert.deepStrictEqual(s.model.extraModels, extraModels);
    }),
  );

  it.effect(
    "moving to another machine keeps the repository's folder there, as apps/web (#68072)",
    () =>
      Effect.gen(function* () {
        const at = (
          id: string,
          environmentId: EnvironmentId,
          rootPath: string,
          folder: string,
        ) => ({
          ...project(id, `${rootPath}${folder}`),
          environmentId,
          repositoryIdentity: { ...sameRepository, rootPath },
        });
        const s = yield* Story.make(NewThreadViewNoDeps, {
          ...props,
          projects: [
            at("app", LOCAL_ENVIRONMENT_ID, "/workspace/app", ""),
            at("app-web", LOCAL_ENVIRONMENT_ID, "/workspace/app", "/apps/web"),
            // The other machine lists the repository's root first.
            at("remote-app", remoteEnvironmentId, "/srv/app", ""),
            at("remote-web", remoteEnvironmentId, "/srv/app", "/apps/web"),
          ],
          environments: [
            { environmentId: LOCAL_ENVIRONMENT_ID, label: "Local" },
            { environmentId: remoteEnvironmentId, label: "Build box" },
          ],
          initialProject: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: ProjectId.make("app-web"),
          },
        });
        s.shared(I18n, { locale: "en" })
          .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
          .shared(AppClock, AFTER_RESET)
          .loaded("catalog", catalog(false))
          .loaded("config", config({}))
          .loaded("projectFile", null)
          .loaded("repositories", NO_REPOSITORIES)
          .loaded("status", plainFolder);
        s.send(NewThreadMessage.SelectedEnvironment({ environmentId: remoteEnvironmentId }))
          .keepPending("catalog")
          .keepPending("config")
          .keepPending("repositories")
          .keepPending("status");
        assert.strictEqual(s.model.selectedProjectId, ProjectId.make("remote-web"));
      }),
  );

  it.effect("a draft naming saved API keys stays on their machine, as apps/web (#57906)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [
          { ...project("app", "/workspace/app"), repositoryIdentity: sameRepository },
          {
            ...project("remote-app", "/srv/app"),
            environmentId: remoteEnvironmentId,
            repositoryIdentity: sameRepository,
          },
        ],
        environments: [
          { environmentId: LOCAL_ENVIRONMENT_ID, label: "Local" },
          { environmentId: remoteEnvironmentId, label: "Build box" },
        ],
        initialProject: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("app") },
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder);
      s.send(NewThreadMessage.ChangedComposerSavedKeys({ present: true }))
        .send(NewThreadMessage.SelectedEnvironment({ environmentId: remoteEnvironmentId }))
        .send(
          NewThreadMessage.SelectedProject({
            project: {
              environmentId: remoteEnvironmentId,
              projectId: ProjectId.make("remote-app"),
            },
          }),
        );
      assert.deepStrictEqual(
        [s.model.selectedEnvironmentId, s.model.selectedProjectId],
        [LOCAL_ENVIRONMENT_ID, ProjectId.make("app")],
      );
    }),
  );

  it.effect("keeps a draft's terminal and right panel under its thread, which it starts as", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("draft-thread");
      const key = scopedThreadKey({ environmentId: LOCAL_ENVIRONMENT_ID, threadId });
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
        draftId: DraftId.make("never-saved"),
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .shared(RightPanelStore, emptyStore("rightPanel"))
        .shared(TerminalStore, emptyStore("terminal"))
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder)
        .expectExact(MintDraftThread)
        .resolve(MintDraftThread, NewThreadMessage.MintedDraftThread({ threadId }));

      const opened = TerminalStore.set({
        state: { terminalUiStateByThreadKey: { [key]: { terminalOpen: true } } },
        version: 4,
      });
      s.send(NewThreadMessage.PressedToggleTerminal())
        .expectExact(opened)
        .resolve(opened, Component.noop);

      s.send(submitted)
        .sent(Toast.Owner, Toast.close(draftNotSentToastId(DraftId.make("never-saved"))))
        .expectExact(LaunchThreads);
      const args = s.pending[0]?.command.args;
      assert.strictEqual(isLaunch(args) ? args.threadId : null, threadId);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect(
    "opens a composer chip's file or pull request in the draft's right panel, as apps/web",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("draft-thread");
        const key = scopedThreadKey({ environmentId: LOCAL_ENVIRONMENT_ID, threadId });
        const s = yield* Story.make(NewThreadViewNoDeps, {
          ...props,
          projects: [project("app", "/workspace/app")],
          draftId: DraftId.make("never-saved"),
        });
        s.shared(I18n, { locale: "en" })
          .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
          .shared(AppClock, AFTER_RESET)
          .shared(RightPanelStore, emptyStore("rightPanel"))
          .shared(TerminalStore, emptyStore("terminal"))
          .loaded("catalog", catalog(false))
          .loaded("config", config({}))
          .loaded("projectFile", null)
          .loaded("repositories", NO_REPOSITORIES)
          .loaded("status", plainFolder)
          .expectExact(MintDraftThread)
          .resolve(MintDraftThread, NewThreadMessage.MintedDraftThread({ threadId }));

        const opened = RightPanelStore.set(withRightPanelOpen(emptyStore("rightPanel"), key, true));
        s.send(NewThreadMessage.RequestedComposerOpenFile({ path: "src/app.ts" }))
          .expectExact(opened)
          .resolve(opened, Component.noop);
        assert.deepStrictEqual(
          s.model.panelRequest?.ask,
          PanelAsk.OpenFile({ path: "src/app.ts", line: 1 }),
        );

        const url = "https://github.com/acme/app/pull/7";
        s.send(NewThreadMessage.RequestedComposerOpenChangeRequest({ url })).expectExact(
          ResolveChangeRequestLink,
        );
        const ask = PanelAsk.OpenPullRequest({
          host: "github.com",
          repository: "acme/app",
          number: 7,
        });
        s.resolve(ResolveChangeRequestLink, LinkResolution.Ask({ ask }))
          .expectExact(opened)
          .resolve(opened, Component.noop);
        assert.deepStrictEqual(s.model.panelRequest?.ask, ask);
      }),
  );

  const worktreeStory = (fields: { readonly repositories?: WorktreeRepositories } = {}) =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
        .shared(AppClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", fields.repositories ?? NO_REPOSITORIES)
        .loaded("status", plainFolder);
      return s;
    });

  it.effect("the branch list loads more refs as it reaches its end, as apps/web (#47892)", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain).send(
        NewThreadMessage.LoadedRefs({
          cwd: "/workspace/app",
          query: "",
          refs: [ref("main", { current: true, isDefault: true })],
          nextCursor: 1,
          totalCount: 5,
        }),
      );
      s.send(NewThreadMessage.ReachedRefsEnd()).expectExact(
        LoadMoreDraftRefs.make({ cwd: "/workspace/app", cursor: 1, query: "" }),
      );
      assert.isTrue(s.model.refsLoadingMore);
      // The end showing again while the page loads asks for nothing more.
      s.keepPending(LoadMoreDraftRefs).send(NewThreadMessage.ReachedRefsEnd());
      assert.strictEqual(s.pending.length, 1);
      s.resolve(LoadMoreDraftRefs, {
        refs: [ref("feature"), ref("fix")],
        nextCursor: null,
        totalCount: 3,
      });
      assert.deepStrictEqual(
        s.model.refs.map((entry) => entry.name),
        ["main", "feature", "fix"],
      );
      s.send(NewThreadMessage.ReachedRefsEnd()).expectNone();
    }),
  );

  it.effect("the branch search finds refs on the server, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain).send(NewThreadMessage.RequestedOpenPicker({ picker: "branch" }));
      s.keepPending("sourceControlWrite").send(
        NewThreadMessage.UpdatedBranchQuery({ query: "feature login" }),
      );
      // Git refs hold no whitespace, so the server searches `feature-login`.
      assert.isTrue(s.subscriptions.some((key) => key.includes("feature-login")));
      // The unfiltered list that lands late is not the search's.
      s.send(
        NewThreadMessage.LoadedRefs({
          cwd: "/workspace/app",
          query: "",
          refs: [ref("main", { current: true, isDefault: true })],
          nextCursor: 1,
          totalCount: 5,
        }),
      );
      assert.deepStrictEqual(s.model.refs, []);
      s.send(
        NewThreadMessage.LoadedRefs({
          cwd: "/workspace/app",
          query: "feature-login",
          refs: [ref("feature-login")],
          nextCursor: 1,
          totalCount: 5,
        }),
      );
      assert.deepStrictEqual(
        s.model.refs.map((entry) => entry.name),
        ["feature-login"],
      );
      s.send(NewThreadMessage.ReachedRefsEnd()).expectExact(
        LoadMoreDraftRefs.make({ cwd: "/workspace/app", cursor: 1, query: "feature-login" }),
      );
      s.resolve(LoadMoreDraftRefs, {
        refs: [ref("feature-login-2")],
        nextCursor: null,
        totalCount: 2,
      });
      assert.deepStrictEqual(
        s.model.refs.map((entry) => entry.name),
        ["feature-login", "feature-login-2"],
      );
    }),
  );

  it.effect("asks before a project's worktree commands run, then starts the thread", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain)
        .send(appRefs)
        .send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
        .send(submitted)
        .expectExact(CheckWorktreeLayout)
        .resolve(
          CheckWorktreeLayout,
          NewThreadMessage.FoundUnapprovedWorktreeLayout({
            commands: [{ kind: "create", command: "./setup.sh", approved: false }],
          }),
        )
        .expectNone();
      assert.strictEqual(s.model.layoutApproval?.open, true);
      s.send(NewThreadMessage.PressedApproveWorktreeLayout())
        .expectExact(ApproveWorktreeLayout)
        .resolve(ApproveWorktreeLayout, NewThreadMessage.SucceededApproveWorktreeLayout())
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("a cancelled or blocked approval hands the prompt back to the composer", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain)
        .send(appRefs)
        .send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
        .send(submitted)
        .resolve(
          CheckWorktreeLayout,
          NewThreadMessage.FoundUnapprovedWorktreeLayout({
            commands: [{ kind: "create", command: "./setup.sh", approved: false }],
          }),
        )
        .send(NewThreadMessage.PressedCancelWorktreeLayout())
        .expectNone();
      assert.strictEqual(s.model.pendingLaunch, null);
      assert.deepStrictEqual(s.model.composerRequest?.ask, { _tag: "Insert", text: "Ship it" });

      s.send(submitted)
        .resolve(CheckWorktreeLayout, NewThreadMessage.BlockedWorktreeLayout({ message: "nope" }))
        .expectNone();
      assert.strictEqual(s.model.error, "nope");
      assert.strictEqual(s.model.composerRequest?.seq, 2);
    }),
  );

  it.effect("a New worktree starts from remote as Settings says, and can switch it off", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain)
        .send(appRefs)
        .send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
        .send(NewThreadMessage.PickedBranch({ branch: "origin/main" }))
        .send(submitted)
        .resolve(CheckWorktreeLayout, NewThreadMessage.ClearedWorktreeLayout())
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, {
        type: "worktree",
        baseRef: "origin/main",
        startFromOrigin: true,
      });
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }))
        .send(NewThreadMessage.ToggledStartFromOrigin({ startFromOrigin: false }))
        .send(submitted)
        .resolve(CheckWorktreeLayout, NewThreadMessage.ClearedWorktreeLayout())
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, {
        type: "worktree",
        baseRef: "origin/main",
      });
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("a remote base keeps Auto balance, a local branch pins the machine", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain)
        .send(appRefs)
        .send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
        .given((model) => ({ ...model, environmentSelection: "auto" }))
        .send(NewThreadMessage.PickedBranch({ branch: "origin/main" }));
      assert.strictEqual(s.model.environmentSelection, "auto");
      s.send(NewThreadMessage.PickedBranch({ branch: "main" }));
      assert.strictEqual(s.model.environmentSelection, "manual");
    }),
  );

  it.effect("a branch checked out in another worktree moves the draft into it", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain)
        .send(appRefs)
        .send(NewThreadMessage.PickedBranch({ branch: "feature" }))
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, {
        type: "existing_worktree",
        worktreePath: "/worktrees/feature",
        branch: "feature",
      });
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect(
    "a pull request checked out from the branch picker starts the draft in its worktree and links to the thread it becomes, as apps/web",
    () =>
      Effect.gen(function* () {
        const url = "https://github.com/t3tools/t3code/pull/142";
        const s = yield* worktreeStory();
        s.loaded("status", onMain)
          .send(appRefs)
          .send(NewThreadMessage.PressedCheckoutPullRequest({ reference: url }));
        assert.deepStrictEqual(s.model.pullRequestDialog, { reference: url, seq: 1 });
        s.send(
          NewThreadMessage.PreparedPullRequestThread({
            branch: "feat/effect-ui",
            worktreePath: "/worktrees/pr-142",
            pullRequestUrl: url,
          }),
        );
        assert.isNull(s.model.pullRequestDialog);
        assert.deepStrictEqual(s.model.checkoutPullRequest, { url, branch: "feat/effect-ui" });
        s.send(submitted).expectExact(LaunchThreads);
        assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, {
          type: "existing_worktree",
          worktreePath: "/worktrees/pr-142",
          branch: "feat/effect-ui",
        });
        s.resolve(
          LaunchThreads,
          NewThreadMessage.SucceededLaunchThread({
            threadId: ThreadId.make("thread-pr"),
            background: false,
          }),
        );
        const link = s.current.pending.find(
          ({ command }) => command.name === "t3/NewThreadLinkCheckoutPullRequest",
        );
        assert.deepStrictEqual(link?.command.args, {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: ThreadId.make("thread-pr"),
          url,
        });
        s.emitted(
          NewThreadEvents.StartedThread({
            thread: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: ThreadId.make("thread-pr") },
          }),
        )
          .resolve(LinkCheckoutPullRequest, Component.noop)
          .resolve(Router.Push, "navigated");
      }),
  );

  const pendingStatusStory = Effect.gen(function* () {
    const s = yield* Story.make(NewThreadViewNoDeps, {
      ...props,
      projects: [project("app", "/workspace/app")],
    });
    s.shared(I18n, { locale: "en" })
      .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
      .shared(AppClock, AFTER_RESET)
      .loaded("catalog", catalog(false))
      .loaded("config", config({}))
      .loaded("projectFile", null)
      .loaded("repositories", NO_REPOSITORIES)
      .keepPending("status");
    return s;
  });
  const heldSend = `held-send:${JSON.stringify(`${LOCAL_ENVIRONMENT_ID}:app`)}`;
  const listsRefs = (s: { readonly subscriptions: ReadonlyArray<string> }) =>
    s.subscriptions.some((key) => key.startsWith("refs:"));

  it.effect("lists the checkout's refs only while the branch menu is open", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.loaded("status", onMain);
      assert.isFalse(listsRefs(s));
      s.send(NewThreadMessage.RequestedOpenPicker({ picker: "branch" }));
      assert.isTrue(listsRefs(s));
      s.loaded("sourceControlWrite", [LOCAL_ENVIRONMENT_ID]);
      s.send(NewThreadMessage.RequestedClosePicker());
      assert.isFalse(listsRefs(s));
    }),
  );

  it.effect(
    "a New worktree send waits for git status and the refs, then starts from the default branch",
    () =>
      Effect.gen(function* () {
        const s = yield* pendingStatusStory;
        s.send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
          .send(submitted)
          .expectNone();
        assert.isNotNull(s.model.heldSend);
        assert.isTrue(listsRefs(s));
        s.loaded("status", checkoutStatus("feature"));
        assert.notInclude(s.subscriptions, heldSend);
        s.send(
          NewThreadMessage.LoadedRefs({
            cwd: "/workspace/app",
            query: "",
            refs: [ref("feature", { current: true }), ref("main", { isDefault: true })],
            nextCursor: null,
            totalCount: null,
          }),
        ).subscription(heldSend, NewThreadMessage.LoadedHeldSendMachine());
        assert.isNull(s.model.heldSend);
        s.resolve(CheckWorktreeLayout, NewThreadMessage.ClearedWorktreeLayout()).expectExact(
          LaunchThreads,
        );
        assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, {
          type: "worktree",
          baseRef: "main",
          startFromOrigin: true,
        });
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
  );

  it.effect(
    "a held New worktree send in a plain folder runs in the folder once status says so",
    () =>
      Effect.gen(function* () {
        const s = yield* pendingStatusStory;
        s.send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
          .send(submitted)
          .expectNone()
          .loaded("status", plainFolder)
          .subscription(heldSend, NewThreadMessage.LoadedHeldSendMachine())
          .expectExact(LaunchThreads);
        assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, { type: "root" });
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
  );

  it.effect(
    "a New worktree send to a server that checks the project itself goes before git status, as apps/web (#54929)",
    () =>
      Effect.gen(function* () {
        const s = yield* pendingStatusStory;
        const base = config({});
        s.loaded("config", {
          ...base,
          environment: {
            ...base.environment,
            capabilities: { ...base.environment.capabilities, worktreeLaunchWithoutBaseRef: true },
          },
        });
        s.send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" })).send(submitted);
        assert.isNull(s.model.heldSend);
        s.resolve(CheckWorktreeLayout, NewThreadMessage.ClearedWorktreeLayout()).expectExact(
          LaunchThreads,
        );
        assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, {
          type: "worktree",
          startFromOrigin: true,
        });
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
  );

  it.effect("a send that needs no base branch goes before git status arrives", () =>
    Effect.gen(function* () {
      const s = yield* pendingStatusStory;
      s.send(submitted).expectExact(LaunchThreads);
      assert.isNull(s.model.heldSend);
      assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, { type: "root" });
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("a New worktree from remote looks up its unlisted base by name", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      const lookup = (k: string) => k.startsWith("selected-ref:");
      s.loaded("status", onMain)
        .send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
        .send(NewThreadMessage.PickedBranch({ branch: "main" }))
        .send(NewThreadMessage.ToggledStartFromOrigin({ startFromOrigin: true }));
      assert.isTrue(s.subscriptions.some(lookup));
      s.send(NewThreadMessage.LoadedSelectedRef({ cwd: "/workspace/app", ref: ref("main") }));
      assert.isFalse(s.subscriptions.some(lookup));
      assert.deepStrictEqual(
        s.model.refs.map((listed) => listed.name),
        ["main"],
      );
    }),
  );

  it.effect("a plain folder's worktree takes the chosen repositories from their own branches", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory({
        repositories: {
          choices: [
            { repositoryPath: "/workspace/app/api", name: "api", relativePath: "api" },
            { repositoryPath: "/workspace/app/web", name: "web", relativePath: "web" },
          ],
          tracksGitRepositories: true,
        },
      });
      s.send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
        .send(NewThreadMessage.ChoseWorktreeRepositories({ repositories: ["/workspace/app/web"] }))
        .resolve(RememberWorktreeChoice, Component.noop)
        .send(submitted)
        .resolve(CheckWorktreeLayout, NewThreadMessage.ClearedWorktreeLayout())
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launchedInputs(s)[0]?.workspace, {
        type: "worktree",
        baseRef: "HEAD",
        startFromOrigin: true,
        repositories: [{ path: "/workspace/app/web" }],
      });
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("re-reads the folders on return while no repository has a commit", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory({
        repositories: { choices: [], tracksGitRepositories: true },
      });
      const windowFocus = 'effect/ui/html/window:"focus"';
      s.send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }));
      assert.include(s.subscriptions, windowFocus);
      s.subscription(windowFocus, NewThreadMessage.FocusedWindow())
        .expectExact(RefreshWorktreeRepositories)
        .resolve(RefreshWorktreeRepositories, Component.noop);
    }),
  );

  it.effect("a draft offers New worktree once a tracked folder becomes a Git repository", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory({
        repositories: { choices: [], tracksGitRepositories: false },
      });
      const windowFocus = 'effect/ui/html/window:"focus"';
      // Still on the current checkout: New worktree is not offered yet, so it can't be picked.
      assert.include(s.subscriptions, windowFocus);
      s.subscription(windowFocus, NewThreadMessage.FocusedWindow())
        .expectExact(RefreshWorktreeRepositories)
        .resolve(RefreshWorktreeRepositories, Component.noop)
        .loaded("projectFile", null)
        .loaded("repositories", {
          choices: [{ repositoryPath: "/workspace/app/api", name: "api", relativePath: "api" }],
          tracksGitRepositories: true,
        });
      assert.notInclude(s.subscriptions, windowFocus);
    }),
  );

  describe("on a project on two machines", () => {
    const draftId = DraftId.make("draft-1");
    const closedNotSent = Toast.close(draftNotSentToastId(draftId));
    const balancing = { ...DEFAULT_CLIENT_SETTINGS, loadBalancingEnabled: true };
    const twoMachines = {
      ...props,
      projects: [
        { ...project("app", "/workspace/app"), repositoryIdentity: sameRepository },
        {
          ...project("remote-app", "/srv/app"),
          environmentId: remoteEnvironmentId,
          repositoryIdentity: sameRepository,
        },
      ],
      environments: [
        { environmentId: LOCAL_ENVIRONMENT_ID, label: "Local" },
        { environmentId: remoteEnvironmentId, label: "Build box" },
      ],
      initialProject: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("app") },
    };
    const machineCheck = `machine-check:${JSON.stringify(
      JSON.stringify([[LOCAL_ENVIRONMENT_ID, remoteEnvironmentId], {}]),
    )}`;
    const isCheck = Schema.is(
      Schema.Struct({
        candidates: Schema.Array(Schema.Struct({ environmentId: Schema.String })),
        forSend: Schema.Boolean,
      }),
    );
    const checked = (s: { readonly pending: ReadonlyArray<Steps.Pending<NewThreadMessage>> }) => {
      const args = s.pending[0]?.command.args;
      return isCheck(args)
        ? { machines: args.candidates.map((c) => c.environmentId), forSend: args.forSend }
        : null;
    };
    const balancedStory = Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, twoMachines);
      s.given((model) => ({ ...model, draftId }))
        .shared(I18n, { locale: "en" })
        .shared(AppClock, AFTER_RESET)
        .loaded("clientSettings", balancing)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("projectFile", null)
        .loaded("repositories", NO_REPOSITORIES)
        .loaded("status", plainFolder);
      return s;
    });

    it.effect("load balancing picks the draft's machine from their resources", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.subscription(machineCheck, NewThreadMessage.ElapsedMachineCheckInterval()).expectExact(
          CheckMachines,
        );
        assert.deepStrictEqual(checked(s), {
          machines: [LOCAL_ENVIRONMENT_ID, remoteEnvironmentId],
          forSend: false,
        });
        s.resolve(
          CheckMachines,
          NewThreadMessage.CheckedMachines({
            environmentId: remoteEnvironmentId,
            failed: false,
            forSend: false,
          }),
        )
          .keepPending("catalog")
          .keepPending("config")
          .keepPending("repositories")
          .keepPending("status");
        assert.deepStrictEqual(
          [s.model.selectedProjectId, s.model.loadBalancedEnvironmentId],
          [ProjectId.make("remote-app"), remoteEnvironmentId],
        );
      }),
    );

    it.effect("a draft balanced to a machine that went offline is balanced again (#55121)", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.subscription(machineCheck, NewThreadMessage.ElapsedMachineCheckInterval()).expectExact(
          CheckMachines,
        );
        s.resolve(
          CheckMachines,
          NewThreadMessage.CheckedMachines({
            environmentId: remoteEnvironmentId,
            failed: false,
            forSend: false,
          }),
        )
          // The picked machine's config and catalog, which stay known once it drops off.
          .loaded("catalog", catalog(false))
          .loaded("config", config({}))
          .keepPending("repositories")
          .keepPending("status")
          .keepPending("projectFile");
        assert.strictEqual(s.model.loadBalancedEnvironmentId, remoteEnvironmentId);
        // The build box drops off: the next check moves the draft to a connected machine.
        s.props((current) => ({
          ...current,
          environments: [{ environmentId: LOCAL_ENVIRONMENT_ID, label: "Local" }],
        }))
          .send(NewThreadMessage.ElapsedMachineCheckInterval())
          .expectExact(CheckMachines);
        assert.deepStrictEqual(checked(s)?.machines, [LOCAL_ENVIRONMENT_ID]);
        s.resolve(
          CheckMachines,
          NewThreadMessage.CheckedMachines({
            environmentId: LOCAL_ENVIRONMENT_ID,
            failed: false,
            forSend: false,
          }),
        );
        s.keepPending("catalog").keepPending("config");
        assert.deepStrictEqual(
          [s.model.selectedProjectId, s.model.loadBalancedEnvironmentId],
          [ProjectId.make("app"), LOCAL_ENVIRONMENT_ID],
        );
      }),
    );

    it.effect(
      "a draft balanced to a machine that went offline with its config is balanced again, unless it holds attachments (#55121)",
      () =>
        Effect.gen(function* () {
          const s = yield* balancedStory;
          s.subscription(machineCheck, NewThreadMessage.ElapsedMachineCheckInterval()).expectExact(
            CheckMachines,
          );
          s.resolve(
            CheckMachines,
            NewThreadMessage.CheckedMachines({
              environmentId: remoteEnvironmentId,
              failed: false,
              forSend: false,
            }),
          )
            // The machine's config and catalog never arrive: it is gone.
            .keepPending("catalog")
            .keepPending("config")
            .keepPending("repositories")
            .keepPending("status")
            .send(NewThreadMessage.SelectedComposerModel({ provider: claude, model: "haiku" }))
            .resolve(SaveStickyModel, Component.noop);
          const toLocal = NewThreadMessage.CheckedMachines({
            environmentId: LOCAL_ENVIRONMENT_ID,
            failed: false,
            forSend: false,
          });
          s.props((current) => ({
            ...current,
            environments: [{ environmentId: LOCAL_ENVIRONMENT_ID, label: "Local" }],
          }));
          // Attachments uploaded there keep the draft where they are.
          s.send(NewThreadMessage.ChangedComposerAttachments({ present: true }))
            .send(NewThreadMessage.ElapsedMachineCheckInterval())
            .expectExact(CheckMachines)
            .resolve(CheckMachines, toLocal);
          assert.strictEqual(s.model.loadBalancedEnvironmentId, remoteEnvironmentId);
          s.send(NewThreadMessage.ChangedComposerAttachments({ present: false }))
            .send(NewThreadMessage.ElapsedMachineCheckInterval())
            .expectExact(CheckMachines);
          assert.deepStrictEqual(checked(s)?.machines, [LOCAL_ENVIRONMENT_ID]);
          s.resolve(CheckMachines, toLocal);
          assert.strictEqual(s.model.loadBalancedEnvironmentId, LOCAL_ENVIRONMENT_ID);
        }),
    );

    it.effect("a send before any machine is picked stays in the composer", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.send(submitted)
          .sent(Toast.Owner, closedNotSent)
          .sent(
            Toast.Owner,
            Toast.add({
              id: "load-balancing-send",
              variant: "warning",
              title: "Checking machine resources",
              description:
                "Resource checks are still running. You can choose a machine in the composer.",
            }),
          );
        assert.strictEqual(s.model.composerRequest?.ask._tag, "Insert");
      }),
    );

    it.effect("checks the machines again before sending, then sends where it is best", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.given((model) => ({
          ...model,
          environmentSelection: "auto",
          loadBalancedEnvironmentId: LOCAL_ENVIRONMENT_ID,
        }))
          .send(submitted)
          .sent(Toast.Owner, closedNotSent)
          .expectExact(CheckMachines);
        assert.isTrue(checked(s)?.forSend);
        s.resolve(
          CheckMachines,
          NewThreadMessage.CheckedMachines({
            environmentId: LOCAL_ENVIRONMENT_ID,
            failed: false,
            forSend: true,
          }),
        ).expectExact(LaunchThreads);
        assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app"]);
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
    );

    it.effect("a machine picked by hand ends load balancing for the draft", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.send(NewThreadMessage.SelectedEnvironment({ environmentId: LOCAL_ENVIRONMENT_ID }))
          .send(submitted)
          .sent(Toast.Owner, closedNotSent)
          .expectExact(LaunchThreads);
        assert.strictEqual(s.model.environmentSelection, "manual");
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
    );

    it.effect("a clone on another machine moves the draft there, held while its files copy", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        const cloned = {
          environmentId: EnvironmentId.make("laptop"),
          projectId: ProjectId.make("c"),
        };
        s.send(NewThreadMessage.PickedAddToMachine({ targetEnvironmentId: cloned.environmentId }));
        assert.deepStrictEqual(s.model.addToMachine, { targetEnvironmentId: cloned.environmentId });
        s.send(NewThreadMessage.StartedCloneToMachine({ project: cloned }))
          .keepPending("catalog")
          .keepPending("config");
        assert.deepStrictEqual(
          [s.model.addToMachine, s.model.selectedEnvironmentId, s.model.environmentSelection],
          [null, cloned.environmentId, "manual"],
        );
        // The copy outlives the dialog, as apps/web's useFileCopies; a failed copy stays on the
        // clone's draft until dismissed.
        const dismissed = ProjectFileCopies.set(scopedProjectKey(cloned), null);
        s.shared(ProjectFileCopies, { failures: [".env: denied"], targetLabel: "Laptop" })
          .send(NewThreadMessage.DismissedFileCopyFailure())
          .expectExact(dismissed)
          .resolve(dismissed, Component.noop);
      }),
    );

    it.effect("Auto balance keeps a draft with attachments on its machine", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.given((model) => ({ ...model, environmentSelection: "manual" }))
          .send(NewThreadMessage.PickedAutoEnvironment())
          .expectExact(ReadDraftAttachments)
          .resolve(
            ReadDraftAttachments,
            NewThreadMessage.ReadAutoEnvironmentAttachments({ attached: true }),
          )
          .sent(
            Toast.Owner,
            Toast.add({
              id: "load-balancing-attachments",
              variant: "warning",
              title: "Keep attachments on this machine",
              description:
                "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
            }),
          );
        assert.strictEqual(s.model.environmentSelection, "manual");
      }),
    );

    it.effect("a send checks only the machines that can read its attached threads", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.given((model) => ({
          ...model,
          environmentSelection: "auto",
          loadBalancedEnvironmentId: LOCAL_ENVIRONMENT_ID,
        }))
          .send(
            NewThreadMessage.SubmittedComposerPrompt({
              ...submitted,
              threadMentions: [
                {
                  threadId: ThreadId.make("remote-thread"),
                  title: "Remote",
                  environmentId: remoteEnvironmentId,
                },
              ],
            }),
          )
          .sent(Toast.Owner, closedNotSent)
          .expectExact(CheckMachines);
        assert.deepStrictEqual(checked(s)?.machines, [remoteEnvironmentId]);
        s.resolve(
          CheckMachines,
          NewThreadMessage.CheckedMachines({ environmentId: null, failed: false, forSend: true }),
        ).sent(
          Toast.Owner,
          Toast.add({
            id: "load-balancing-send",
            variant: "warning",
            title: "Choose a machine to continue",
            description:
              "No eligible machine has available resources. Choose a machine in the composer to override.",
          }),
        );
      }),
    );

    it.effect("a send no machine can read every attached thread stays in the composer", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.send(
          NewThreadMessage.SubmittedComposerPrompt({
            ...submitted,
            threadMentions: [
              { threadId: ThreadId.make("a"), title: "A" },
              { threadId: ThreadId.make("b"), title: "B", environmentId: remoteEnvironmentId },
            ],
          }),
        )
          .sent(Toast.Owner, closedNotSent)
          .sent(
            Toast.Owner,
            Toast.add({
              id: "load-balancing-send",
              variant: "warning",
              title: "Checking machine resources",
              description:
                "Resource checks are still running. You can choose a machine in the composer.",
            }),
          );
        s.given((model) => ({ ...model, machineCheck: "done" }))
          .send(
            NewThreadMessage.SubmittedComposerPrompt({
              ...submitted,
              threadMentions: [
                { threadId: ThreadId.make("a"), title: "A" },
                { threadId: ThreadId.make("b"), title: "B", environmentId: remoteEnvironmentId },
              ],
            }),
          )
          .sent(Toast.Owner, closedNotSent)
          .sent(
            Toast.Owner,
            Toast.add({
              id: "load-balancing-send",
              variant: "warning",
              title: "Choose a machine to continue",
              description:
                "No machine can read every attached thread. Choose a machine in the composer or remove the threads.",
            }),
          );
      }),
    );

    it.effect("an unbalanced send with attachments starts on the draft's machine", () =>
      Effect.gen(function* () {
        const s = yield* balancedStory;
        s.send(
          NewThreadMessage.SubmittedComposerPrompt({
            ...submitted,
            attachments: [
              {
                type: "image",
                id: "img-1",
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 1,
              },
            ],
          }),
        )
          .sent(Toast.Owner, closedNotSent)
          .expectExact(LaunchThreads);
        assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app"]);
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
      }),
    );
  });
});

it("auto balance counts the draft machine's links when no machine holds every attached thread, as apps/web (#56052)", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const read = (
    threads: ReadonlyArray<EnvironmentId>,
    draft: EnvironmentId,
    linked: ReadonlyArray<EnvironmentId>,
  ) => machinesReadingEveryThread([local, remote], threads, draft, linked);
  // A machine holding every thread wins, even when the draft's machine links to it.
  assert.deepStrictEqual(read([remote], local, [remote]), [remote]);
  assert.deepStrictEqual(read([local, remote], local, [remote]), [local]);
  assert.deepStrictEqual(read([local, remote], local, []), []);
  assert.deepStrictEqual(read([local, remote], remote, []), []);
});
