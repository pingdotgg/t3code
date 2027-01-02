import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Story from "effect/ui/testing/Story";

import { I18n } from "../../i18n/I18n.ts";
import { serverConfig } from "../../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  AddProjectToMachineDialog,
  AddProjectToMachineEvents,
  AddProjectToMachineMessage,
  StartCloneToMachine,
} from "./AddProjectToMachineDialog.ts";

const buildBox = EnvironmentId.make("build-box");

const props = {
  project: {
    id: ProjectId.make("app"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    title: "app",
    workspaceRoot: "/workspace/app",
    defaultProvider: null,
    defaultModel: null,
    repositoryIdentity: Schema.decodeSync(RepositoryIdentity)({
      canonicalKey: "github.com/t3tools/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:t3tools/app.git",
      },
    }),
  },
  sourceLabel: "Local",
  sourceMachine: "laptop" as const,
  targets: [{ environmentId: buildBox, label: "Build box", machine: "server" as const }],
  initialTargetId: buildBox,
};

/** Git for Windows reports the repository's top folder with forward slashes. */
const windowsRepository = Schema.decodeSync(RepositoryIdentity)({
  canonicalKey: "github.com/t3tools/app",
  rootPath: "c:/users/DEV/Monorepo",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:t3tools/app.git",
  },
});

const listingConfig = serverConfig({
  environment: { capabilities: { ignoredFileListing: true, ignoredFileSearch: true } },
});

const isClone = Schema.is(
  Schema.Struct({
    targetEnvironmentId: Schema.String,
    remoteUrl: Schema.String,
    destinationPath: Schema.String,
    files: Schema.Array(Schema.String),
  }),
);

const subdirectoryOf = Schema.is(Schema.Struct({ subdirectory: Schema.String }));

const waitsUntilReady = Schema.is(Schema.Struct({ waitUntilReady: Schema.Literal(true) }));

describe("AddProjectToMachineDialog", () => {
  it.effect("clones into the target's folder, bringing the env files by default", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddProjectToMachineDialog, props);
      s.shared(I18n, { locale: "en" })
        .loaded("sourceConfig", listingConfig)
        .loaded("targetConfig", serverConfig())
        .loaded("allFiles", {
          files: [
            { path: ".env", byteLength: 120 },
            { path: "apps/web/.env.local", byteLength: 80 },
            { path: "notes.txt", byteLength: 10 },
          ],
          truncated: false,
        })
        .send(AddProjectToMachineMessage.Submitted())
        .expectExact(StartCloneToMachine);
      const args = s.pending[0]?.command.args;
      assert.isTrue(isClone(args));
      if (!isClone(args)) return;
      assert.deepStrictEqual(
        [args.targetEnvironmentId, args.remoteUrl, args.destinationPath, args.files],
        [buildBox, "git@github.com:t3tools/app.git", "~/app", [".env", "apps/web/.env.local"]],
      );
      s.resolve(
        StartCloneToMachine,
        AddProjectToMachineMessage.SucceededStartClone({ projectId: ProjectId.make("cloned") }),
      ).emitted(
        AddProjectToMachineEvents.StartedClone({
          project: { environmentId: buildBox, projectId: ProjectId.make("cloned") },
        }),
      );
    }),
  );

  it.effect(
    "keeps the submitted machine once the clone gives it the project, as apps/web (#69108)",
    () =>
      Effect.gen(function* () {
        const laptop = EnvironmentId.make("laptop");
        const s = yield* Story.make(AddProjectToMachineDialog, {
          ...props,
          targets: [
            { environmentId: laptop, label: "Laptop", machine: "laptop" as const },
            ...props.targets,
          ],
        });
        s.shared(I18n, { locale: "en" })
          .loaded("sourceConfig", serverConfig())
          .loaded("targetConfig", serverConfig())
          .send(AddProjectToMachineMessage.Submitted())
          .expectExact(StartCloneToMachine);
        // Build box has the project now, so the live list no longer offers it.
        s.props((current) => ({ ...current, targets: current.targets.slice(0, 1) }))
          .resolve(
            StartCloneToMachine,
            AddProjectToMachineMessage.SucceededStartClone({ projectId: ProjectId.make("cloned") }),
          )
          .emitted(
            AddProjectToMachineEvents.StartedClone({
              project: { environmentId: buildBox, projectId: ProjectId.make("cloned") },
            }),
          );
      }),
  );

  it.effect("clones over HTTPS when picked, and keeps a failed start open with its reason", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddProjectToMachineDialog, props);
      s.shared(I18n, { locale: "en" })
        .loaded("sourceConfig", serverConfig())
        .loaded("targetConfig", serverConfig())
        .send(AddProjectToMachineMessage.PickedProtocol({ protocol: "https" }))
        .send(AddProjectToMachineMessage.Submitted())
        .expectExact(StartCloneToMachine);
      const args = s.pending[0]?.command.args;
      assert.strictEqual(
        isClone(args) ? args.remoteUrl : null,
        "https://github.com/t3tools/app.git",
      );
      s.resolve(
        StartCloneToMachine,
        AddProjectToMachineMessage.FailedStartClone({ message: "Destination is not empty" }),
      );
      assert.strictEqual(s.model.error, "Destination is not empty");
    }),
  );

  it.effect(
    "waitUntilReady waits for the clone and hands back the project (apps/web onReady)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(AddProjectToMachineDialog, { ...props, waitUntilReady: true });
        s.shared(I18n, { locale: "en" })
          .loaded("sourceConfig", serverConfig())
          .loaded("targetConfig", serverConfig())
          .send(AddProjectToMachineMessage.Submitted())
          .expectExact(StartCloneToMachine);
        const args = s.pending[0]?.command.args;
        assert.isTrue(waitsUntilReady(args));
        s.resolve(
          StartCloneToMachine,
          AddProjectToMachineMessage.SucceededCloneReady({ projectId: ProjectId.make("cloned") }),
        ).emitted(
          AddProjectToMachineEvents.Ready({
            project: { environmentId: buildBox, projectId: ProjectId.make("cloned") },
          }),
        );
      }),
  );
  it.effect(
    "a Windows project below its repository keeps its folder, as Git reports the top with forward slashes, as apps/web (#69446)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(AddProjectToMachineDialog, {
          ...props,
          project: {
            ...props.project,
            workspaceRoot: "C:\\Users\\dev\\monorepo\\Apps\\WebApp",
            repositoryIdentity: windowsRepository,
          },
        });
        s.shared(I18n, { locale: "en" })
          .loaded("sourceConfig", serverConfig())
          .loaded("targetConfig", serverConfig())
          .send(AddProjectToMachineMessage.Submitted())
          .expectExact(StartCloneToMachine);
        const args = s.pending[0]?.command.args;
        assert.strictEqual(subdirectoryOf(args) ? args.subdirectory : null, "Apps/WebApp");
        s.resolve(
          StartCloneToMachine,
          AddProjectToMachineMessage.SucceededStartClone({ projectId: ProjectId.make("cloned") }),
        ).emitted(
          AddProjectToMachineEvents.StartedClone({
            project: { environmentId: buildBox, projectId: ProjectId.make("cloned") },
          }),
        );
      }),
  );
});
