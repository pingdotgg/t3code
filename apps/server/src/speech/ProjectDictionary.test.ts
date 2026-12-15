import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, TextGenerationError } from "@t3tools/contracts";
import { refreshProjectWords } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import { descriptorOf, layerLinkingEnvironment } from "../peer/PeerLinks.testkit.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectDictionary from "./ProjectDictionary.ts";

const layer = ProjectDictionary.layer.pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(ProjectEnrichmentService.layer),
  Layer.provide(ProjectFaviconResolver.layer),
  Layer.provide(T3ProjectFileLoader.layer),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "voice-words-" })),
  Layer.provideMerge(layerLinkingEnvironment(descriptorOf("local", "Studio"))),
);

it.effect(
  "refreshes only changed inputs, respecting the daily budget and edits during generation",
  () => {
    let calls = 0;
    let duringGeneration: Effect.Effect<unknown> = Effect.void;
    const model = Layer.succeed(TextGeneration.TextGeneration, {
      generateCommitMessage: () => Effect.die("unexpected commit"),
      generateBranchName: () => Effect.die("unexpected branch"),
      generatePrContent: () => Effect.die("unexpected PR"),
      generateReviewGuide: () => Effect.die("unexpected review"),
      generateThreadTitle: () => Effect.die("unexpected title"),
      generateTranscriptionPostProcessing: () =>
        Effect.gen(function* () {
          calls++;
          yield* duringGeneration;
          if (calls === 3)
            return yield* new TextGenerationError({ operation: "generate", detail: "unavailable" });
          return { transcription: "Vercel\nSupabase\nSuperbase\nInvented" };
        }),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projects = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const dictionary = yield* ProjectDictionary.ProjectDictionary;
      const projectId = ProjectId.make("demo");
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const readme = path.join(workspaceRoot, "README.md");
      yield* fs.writeFileString(readme, "Use Vercel");
      yield* projects.create({
        projectId,
        commandId: CommandId.make("add"),
        title: "Harbour",
        workspaceRoot,
      });
      const first = yield* dictionary.discover(projectId);
      expect(first.terms).toEqual(["Vercel"]);
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            speechProjectCustomWords: refreshProjectWords([], first.terms),
            speechProjectWordLearning: first.learning,
          },
        },
      });
      const current = settings.getSettings.pipe(
        Effect.map((s) => s.projectSettingsOverrides[projectId]),
      );
      yield* TestClock.adjust("24 hours");
      yield* fs.writeFileString(readme, "Use  Vercel\n");
      yield* dictionary.refreshDue;
      expect(calls).toBe(1);

      const manual = { term: "Supabase", aliases: ["Superbase"] };
      yield* fs.writeFileString(readme, "Use Vercel, Supabase and Superbase");
      duringGeneration = settings
        .modifyProjectSettings(projectId, (entry) => ({
          ...entry,
          speechProjectCustomWords: [manual],
        }))
        .pipe(Effect.orDie);
      yield* dictionary.refreshDue;
      expect((yield* current)?.speechProjectCustomWords).toEqual([
        manual,
        { term: "Vercel", aliases: [], learned: true },
      ]);
      const saved = yield* current;
      duringGeneration = Effect.void;
      yield* fs.writeFileString(readme, "Supabase");
      yield* TestClock.adjust("23 hours");
      yield* dictionary.refreshDue;
      expect(calls).toBe(2);
      yield* TestClock.adjust("1 hour");
      yield* dictionary.refreshDue;
      yield* dictionary.refreshDue;
      expect(calls).toBe(3);
      expect((yield* current)?.speechProjectCustomWords).toEqual(saved?.speechProjectCustomWords);
      yield* TestClock.adjust("24 hours");
      duringGeneration = settings
        .updateSettings({
          projectSettingsOverrides: { [projectId]: { speechProjectCustomWords: [manual] } },
        })
        .pipe(Effect.orDie);
      yield* dictionary.refreshDue;
      expect(yield* current).toEqual({ speechProjectCustomWords: [manual] });
      yield* TestClock.adjust("24 hours");
      yield* dictionary.refreshDue;
      expect(calls).toBe(4);
    }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provide(model))));
  },
);
