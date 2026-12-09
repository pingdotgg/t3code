/**
 * The daily-update skill's saved summaries, read from the output folder its config names. Only
 * reads; the skill itself is the only writer.
 *
 * @module workSignals/dailyUpdates
 */
import type { DailyUpdatesInput, DailyUpdatesResult, DailyUpdatesSetup } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { outputDirectoryFrom, savedDates } from "./dailyUpdates.logic.ts";

const needs = (setup: DailyUpdatesSetup): DailyUpdatesResult => ({
  setup,
  dates: [],
  selected: null,
});

export const readDailyUpdates = Effect.fn("readDailyUpdates")(function* (input: DailyUpdatesInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const skill = path.join(home, ".agents", "skills", "daily-update");
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));

  if ((yield* readText(path.join(skill, "SKILL.md"))) === null) {
    return needs("skill-missing");
  }
  const config = yield* readText(path.join(skill, "config.json"));
  if (config === null) {
    return needs("config-missing");
  }
  const directory = outputDirectoryFrom(config, home);
  if (directory === null) {
    return needs("no-directory");
  }

  const dates = savedDates(
    yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => [])),
  );
  // The date is checked against its pattern by the contract, so it cannot leave the folder.
  const name = input.date ?? "latest";
  const markdown = yield* readText(path.join(directory, `${name}.md`));
  if (markdown === null) return { setup: null, dates, selected: null };
  const json = yield* readText(path.join(directory, `${name}.json`));
  return { setup: null, dates, selected: { date: name, markdown, json } };
});
