#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { Command, Flag } from "effect/cli";

import {
  resolveNightlyReleaseMetadata,
  writeNightlyReleaseOutput,
} from "../resolve-nightly-release.ts";
import { isNewer, newestNightlyTag, type NightlyParts } from "./select-upstream-tag.ts";

const ShaSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/i));

export class NoUpstreamNightlyTagError extends Schema.TaggedError<NoUpstreamNightlyTagError>()(
  "NoUpstreamNightlyTagError",
  {
    sha: Schema.String,
  },
) {
  override get message(): string {
    return `No upstream nightly tag is an ancestor of ${this.sha}.`;
  }
}

const withRun = ([major, minor, patch, date]: NightlyParts, run: number): NightlyParts => [
  major,
  minor,
  patch,
  date,
  run,
];

// Fork run numbers are N*100 + k so a rebuild of one upstream nightly never collides with the next.
export const resolveForkVersion = Effect.fn("resolveForkVersion")(function* (input: {
  readonly upstreamTags: ReadonlyArray<string>;
  readonly forkTags: ReadonlyArray<string>;
  readonly sha: string;
}) {
  const upstream = newestNightlyTag(input.upstreamTags);
  if (!upstream) {
    return yield* new NoUpstreamNightlyTagError({ sha: input.sha });
  }

  const fromUpstream = withRun(upstream.parts, upstream.parts[4] * 100);
  const newestFork = newestNightlyTag(input.forkTags);
  const bumped = newestFork && withRun(newestFork.parts, newestFork.parts[4] + 1);
  const [major, minor, patch, date, run] =
    bumped && isNewer(bumped, fromUpstream) ? bumped : fromUpstream;

  return resolveNightlyReleaseMetadata(`${major}.${minor}.${patch}`, `${date}`, run, input.sha);
});

const readTagFile = Effect.fn("readTagFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(path);
  return contents.split(/\r?\n/).map(String.trim);
});

const command = Command.make(
  "resolve-fork-version",
  {
    upstreamTagsFile: Flag.String("upstream-tags-file").pipe(
      Flag.withDescription("File with one upstream tag per line."),
    ),
    forkTagsFile: Flag.String("fork-tags-file").pipe(
      Flag.withDescription("File with one fork tag per line. May be empty."),
    ),
    sha: Flag.String("sha").pipe(
      Flag.withSchema(ShaSchema),
      Flag.withDescription("Full commit sha being built."),
    ),
    githubOutput: Flag.Boolean("github-output").pipe(
      Flag.withDescription("Write values to GITHUB_OUTPUT instead of stdout."),
      Flag.withDefault(false),
    ),
  },
  ({ upstreamTagsFile, forkTagsFile, sha, githubOutput }) =>
    Effect.gen(function* () {
      const upstreamTags = yield* readTagFile(upstreamTagsFile);
      const forkTags = yield* readTagFile(forkTagsFile);
      const metadata = yield* resolveForkVersion({ upstreamTags, forkTags, sha });
      yield* writeNightlyReleaseOutput(metadata, githubOutput);
    }),
).pipe(Command.withDescription("Resolve the version for a fork nightly release."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
