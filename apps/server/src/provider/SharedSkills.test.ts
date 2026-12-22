import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationProjectShell,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makePickedSkillText } from "../orchestration-v2/pickedSkillText.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as SharedSkills from "./SharedSkills.ts";

const writeSkill = Effect.fn(function* (folder: string, name: string, body: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(folder, name, "SKILL.md");
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, `---\nname: ${name}\ndescription: ${name}.\n---\n\n${body}\n`);
  return file;
});

const instanceId = ProviderInstanceId.make("codex");

const registryListing = (cwd: string, skills: ReadonlyArray<ServerProviderSkill>) =>
  Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
    ProviderRegistry.ProviderRegistry.of({
      ...empty,
      refreshWorkspaceSnapshot: () =>
        Effect.succeed([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
            workspaceSnapshots: [
              { cwd, checkedAt: "2026-01-01T00:00:00.000Z", slashCommands: [], skills },
            ],
          } satisfies ServerProvider,
        ]),
    }),
  ).pipe(Effect.provide(ProviderRegistry.layerEmpty));

it.layer(NodeServices.layer)("SharedSkills", (it) => {
  it.effect("offers every project's skills and sends the text a provider cannot load", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-skills-" });
      const home = path.join(root, "home");
      const here = path.join(root, "here");
      const other = path.join(root, "other");
      const skillsOf = (...folder: ReadonlyArray<string>) =>
        path.join(...folder, ".agents", "skills");

      const own = yield* writeSkill(skillsOf(here), "review", "Review here.");
      yield* writeSkill(skillsOf(home), "review", "Review personal.");
      yield* writeSkill(skillsOf(home), "study", "Study.");
      const deploy = yield* writeSkill(skillsOf(other), "deploy", "Deploy it.");
      yield* writeSkill(skillsOf(other, "apps", "phone"), "phone", "Phone.");
      yield* writeSkill(skillsOf(other, ".repos", "vendored"), "vendored", "Not ours.");

      const shells = [
        { title: "Other", workspaceRoot: other },
      ] as unknown as ReadonlyArray<OrchestrationProjectShell>;
      const shared = yield* SharedSkills.make.pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed(shells),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      );
      const listed = yield* shared.list(here);
      assert.deepEqual(
        listed.map(({ name, shared }) => [name, shared?.project]),
        [
          ["review", undefined],
          ["study", undefined],
          ["deploy", "Other"],
          ["phone", "Other"],
        ],
      );
      assert.equal(listed[0]?.path, own);

      const native = (file: string): ServerProviderSkill => ({
        name: "review",
        path: file,
        enabled: true,
      });
      const textFor = (skills: ReadonlyArray<ServerProviderSkill>, text: string) =>
        Effect.gen(function* () {
          const pickedSkillText = yield* makePickedSkillText;
          return yield* pickedSkillText({
            threadId: ThreadId.make("thread"),
            instanceId,
            cwd: here,
            text,
          });
        }).pipe(
          Effect.provideServiceEffect(
            ProviderRegistry.ProviderRegistry,
            registryListing(here, skills),
          ),
        );
      const once = SharedSkills.addSharedSkills([native(own)], listed);
      assert.equal(yield* textFor(once, "$review this"), "");
      assert.equal(
        yield* textFor(once, "$deploy to staging, then $review"),
        `\n\n<skill>\n<name>deploy</name>\n<path>${deploy}</path>\n---\nname: deploy\ndescription: deploy.\n---\n\nDeploy it.\n</skill>`,
      );
      // Codex loads neither file when two share a name.
      assert.include(
        yield* textFor([native(own), native(`${own}.copy`)], "$review this"),
        "Review here.",
      );
    }),
  );
});
