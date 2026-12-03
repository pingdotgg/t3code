import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ProviderInstanceId,
  RepositoryIdentity,
  type ServerConfig as ServerConfigValue,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { type Steps, Story } from "effect/ui/testing";

import { type ComposerCatalog, LaunchThreadInput } from "../domain/composer/composerSchemas.ts";
import { I18n } from "../i18n/I18n.ts";
import type { WorktreeRepositories } from "../queries/LiveWorktreeRepositories.ts";
import { PersistStoredValue } from "../lib/storage.ts";
import type { ProjectItem } from "../model.ts";
import * as ServerConfigFixtures from "../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { DraftId } from "../routes.ts";
import { RightPanelStore, TerminalStore } from "./app/appCommands.ts";
import { emptyStore } from "./app/appState.ts";
import { CopyText } from "./panel/clipboard.ts";
import type { DraftRef } from "../services/ComposerApi.ts";
import {
  ApproveWorktreeLayout,
  CheckWorktreeLayout,
  EnsureScratch,
  LaunchThreads,
  MintDraftThread,
  NewThreadMessage,
  NewThreadViewNoDeps,
  RememberWorktreeChoice,
} from "./NewThreadView.ts";
import { SidebarClock } from "./sidebar/sidebarClock.ts";

const RESETS_AT = "2026-11-26T05:00:00.000Z";
const BEFORE_RESET = "2026-11-26T04:00:00.000Z";
const AFTER_RESET = "2026-11-26T06:00:00.000Z";
const remoteEnvironmentId = EnvironmentId.make("remote");

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const project = (id: string, workspaceRoot: string): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId: memoryEnvironmentId,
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
  ServerConfigFixtures.serverConfig({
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
  environmentId: memoryEnvironmentId,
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
  primaryEnvironmentId: memoryEnvironmentId,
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
  refs: [
    ref("main", { current: true, isDefault: true }),
    ref("origin/main", { isRemote: true }),
    ref("feature", { worktreePath: "/worktrees/feature" }),
  ],
});

const submitted = NewThreadMessage.SubmittedComposerPrompt({
  text: "Ship it",
  attachments: [],
  modelOptions: [],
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
        .shared(SidebarClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({ scratchWorkspaceRoot: "/scratch" }))
        .loaded("repositories", NO_REPOSITORIES)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(s), ["codex/gpt-5 in app"]);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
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
          .shared(SidebarClock, BEFORE_RESET)
          .loaded("catalog", catalog(false))
          .loaded("config", config({ codexExhaustedUntil: RESETS_AT }))
          .loaded("repositories", NO_REPOSITORIES)
          .send(submitted)
          .expectExact(LaunchThreads);
        // Codex is out of usage: the server's fallback stands in.
        assert.deepStrictEqual(launched(s), ["claudeAgent/haiku in app"]);
        s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));

        s.shared(SidebarClock, AFTER_RESET).send(submitted).expectExact(LaunchThreads);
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
        .shared(SidebarClock, AFTER_RESET)
        .loaded("config", config({}))
        .loaded("catalog", catalog(true))
        .loaded("repositories", NO_REPOSITORIES)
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

  it.effect(
    "a New worktree send with no base branch waits for one instead of running locally",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(NewThreadViewNoDeps, {
          ...props,
          projects: [project("app", "/workspace/app")],
        });
        s.shared(I18n, { locale: "en" })
          .shared(SidebarClock, AFTER_RESET)
          .loaded("catalog", catalog(false))
          .loaded("config", config({}))
          .loaded("repositories", NO_REPOSITORIES)
          // A detached HEAD: a repository with no current branch.
          .send(NewThreadMessage.LoadedRefs({ cwd: "/workspace/app", refs: [ref("main")] }))
          .send(NewThreadMessage.SelectedEnvMode({ envMode: "worktree" }))
          .send(submitted)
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
        .shared(SidebarClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("repositories", NO_REPOSITORIES)
        .send(NewThreadMessage.SelectedComposerModel({ provider: claude, model: "haiku" }))
        .expectExact(PersistStoredValue)
        .resolve(PersistStoredValue, Component.noop)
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
        .shared(SidebarClock, AFTER_RESET)
        .loaded("config", config({}))
        .loaded("catalog", catalog(false))
        .loaded("repositories", NO_REPOSITORIES)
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
        .shared(SidebarClock, AFTER_RESET)
        .loaded("config", config({}))
        .loaded("catalog", catalog(false))
        .loaded("repositories", NO_REPOSITORIES)
        .send(submitted)
        .expectExact(LaunchThreads);
      assert.deepStrictEqual(launched(named), ["codex/gpt-5 in app"]);
      named.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("asks for a project when the draft's project is no longer listed", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        initialProject: { environmentId: memoryEnvironmentId, projectId: ProjectId.make("gone") },
      });
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, AFTER_RESET)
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
        .shared(SidebarClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({ defaultRuntimeMode: "approval-required" }))
        .loaded("repositories", NO_REPOSITORIES)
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
          { environmentId: memoryEnvironmentId, label: "Local" },
          { environmentId: remoteEnvironmentId, label: "Build box" },
        ],
        initialProject: { environmentId: memoryEnvironmentId, projectId: ProjectId.make("app") },
      });
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("repositories", NO_REPOSITORIES)
        .send(NewThreadMessage.SelectedEnvironment({ environmentId: remoteEnvironmentId }))
        .keepPending("catalog")
        .keepPending("config")
        .keepPending("repositories");
      assert.deepStrictEqual(
        [s.model.selectedEnvironmentId, s.model.selectedProjectId],
        [remoteEnvironmentId, ProjectId.make("remote-app")],
      );
    }),
  );

  it.effect("keeps a draft's terminal and right panel under its thread, which it starts as", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("draft-thread");
      const key = scopedThreadKey({ environmentId: memoryEnvironmentId, threadId });
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
        draftId: DraftId.make("never-saved"),
      });
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, AFTER_RESET)
        .shared(RightPanelStore, emptyStore("rightPanel"))
        .shared(TerminalStore, emptyStore("terminal"))
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("repositories", NO_REPOSITORIES)
        .expectExact(MintDraftThread)
        .resolve(MintDraftThread, NewThreadMessage.MintedDraftThread({ threadId }));

      const opened = TerminalStore.set({
        state: { terminalUiStateByThreadKey: { [key]: { terminalOpen: true } } },
        version: 4,
      });
      s.send(NewThreadMessage.PressedToggleTerminal())
        .expectExact(opened)
        .resolve(opened, Component.noop);

      s.send(submitted).expectExact(LaunchThreads);
      const args = s.pending[0]?.command.args;
      assert.strictEqual(isLaunch(args) ? args.threadId : null, threadId);
      s.resolve(LaunchThreads, NewThreadMessage.FailedLaunchThread({ message: "stop" }));
    }),
  );

  it.effect("copies a branch's name from its context menu", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("repositories", NO_REPOSITORIES)
        .send(NewThreadMessage.RightClickedBranch({ branch: "feature/x", x: 10, y: 20 }));
      assert.deepStrictEqual(s.model.branchMenu, { branch: "feature/x", x: 10, y: 20 });
      s.send(NewThreadMessage.PickedCopyBranchName({ branch: "feature/x" }))
        .expectExact(CopyText.make({ text: "feature/x" }))
        .resolve(CopyText, Component.noop);
      assert.isNull(s.model.branchMenu);
    }),
  );

  it.effect("focuses the project picker once the draft starts without a project", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, props);
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({ scratchWorkspaceRoot: "/scratch" }))
        .loaded("repositories", NO_REPOSITORIES)
        .send(NewThreadMessage.PressedStartWithoutProject())
        .expectExact(EnsureScratch)
        .resolve(
          EnsureScratch,
          NewThreadMessage.SucceededEnsureScratch({
            projectId: ProjectId.make("scratch"),
          }),
        )
        .expectExact(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
        .loaded("repositories", NO_REPOSITORIES);
    }),
  );

  const worktreeStory = (fields: { readonly repositories?: WorktreeRepositories } = {}) =>
    Effect.gen(function* () {
      const s = yield* Story.make(NewThreadViewNoDeps, {
        ...props,
        projects: [project("app", "/workspace/app")],
      });
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, AFTER_RESET)
        .loaded("catalog", catalog(false))
        .loaded("config", config({}))
        .loaded("repositories", fields.repositories ?? NO_REPOSITORIES);
      return s;
    });

  it.effect("asks before a project's worktree commands run, then starts the thread", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.send(appRefs)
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
      s.send(appRefs)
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
      s.send(appRefs)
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

  it.effect("a branch checked out in another worktree moves the draft into it", () =>
    Effect.gen(function* () {
      const s = yield* worktreeStory();
      s.send(appRefs)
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
});
