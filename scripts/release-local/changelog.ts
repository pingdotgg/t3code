#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class ReleaseNotesError extends Schema.TaggedError<ReleaseNotesError>()(
  "ReleaseNotesError",
  {
    message: Schema.String,
  },
) {}

export const readOutput = Effect.fn("changelog.readOutput")(function* (
  command: string,
  args: string[],
  input?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdin = input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(input));
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { stdin, stderr: "inherit" }),
  );
  const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
  const code = yield* child.exitCode;
  if (code !== 0) {
    return yield* new ReleaseNotesError({
      message: `${command} exited ${code}: ${output.slice(0, 500)}`,
    });
  }
  return output.trim();
}, Effect.scoped);

const encodeNotes = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const git = (...args: string[]) => readOutput("git", args);

function change(subject: string) {
  const match = /^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/i.exec(subject);
  const kind = match?.[1]?.toLowerCase();
  if (/^(chore|ci|docs|test|build|style|refactor|release)$/.test(kind ?? "")) return [];
  const scope =
    match?.[2] ?? (kind === "feat" || kind === "fix" || kind === "perf" ? undefined : match?.[1]);
  const areas = scope?.split(",").map((name) => name.trim());
  if (
    areas?.every((name) =>
      /^(mobile-nitro|android|release|ci|dev|docs|test|marketing)$/i.test(name),
    )
  )
    return [];
  const title = (match?.[3] ?? subject).replace(/\s*\(#\d+\)$/, "").trim();
  if (!title) return [];
  const label = areas
    ?.map((name) => (name === "ios" ? "iOS" : name.charAt(0).toUpperCase() + name.slice(1)))
    .join(", ");
  return [
    {
      text: `- ${label ? `${label}: ` : ""}${title}`,
      mobile: /\b(mobile|ios|iphone|ipad|testflight)\b/i.test(subject),
      feature: kind === "feat",
    },
  ];
}

export const generateChangelog = Effect.fn("changelog.generate")(function* (
  previous: string,
  ios: boolean,
) {
  const sha = yield* git("rev-parse", "HEAD");
  // A published feed may have no tag (GITHUB_TOKEN cannot tag some workflow commits).
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const knownBase =
    /^[0-9a-f]{40}$/.test(previous) &&
    (yield* spawner.exitCode(
      ChildProcess.make("git", ["merge-base", "--is-ancestor", previous, "HEAD"]),
    )) === 0;
  const tag = knownBase
    ? undefined
    : yield* git("describe", "--tags", "--match", "s3-v*", "--abbrev=0", "--always");
  const base = knownBase ? previous : tag?.startsWith("s3-v") ? tag : undefined;
  const range = base ? [`${base}..HEAD`] : ["-1", "HEAD"];
  const log = yield* git("log", "--no-merges", "--format=%s", ...range, "--");
  const changes = log
    .split("\n")
    .flatMap(change)
    .sort(
      (a, b) =>
        (ios ? Number(b.mobile) - Number(a.mobile) : 0) || Number(b.feature) - Number(a.feature),
    );
  const lines = [...new Set(changes.map(({ text }) => text))];
  if (!lines.length)
    lines.push(
      log ? "- Maintenance updates." : "- Rebuilt from the same source as the previous release.",
    );
  const highlights = lines
    .slice(0, ios ? 16 : 8)
    .map((line) => (line.length > 210 ? `${line.slice(0, 209).toWellFormed()}…` : line));
  const more = lines.length - highlights.length;
  const link = log && base ? `compare/${base}...${sha}` : `commit/${sha}`;
  return {
    sha,
    full: lines.join("\n"),
    highlights,
    more,
    link: `https://github.com/colechristini/t3code/${link}`,
  };
});

const command = Command.make(
  "changelog",
  {
    release: Flag.String("release"),
    previous: Flag.String("previous").pipe(Flag.withDefault("")),
    output: Flag.String("output"),
  },
  Effect.fn("changelog.write")(function* ({ release, previous, output }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { sha, full, highlights, more, link } = yield* generateChangelog(previous, false);
    const header = `S3 Code ${release}`;
    // The desktop updater takes the last eight bullets and displays them in reverse order.
    const notes = yield* encodeNotes(highlights.toReversed().join("\n"));
    yield* fs.writeFileString(
      path.join(output, "changelog.txt"),
      `${header}\n\n${full}\n\n${link}\n`,
    );
    yield* fs.writeFileString(
      path.join(output, "notes.yml"),
      `\nreleaseCommit: ${sha}\nreleaseNotes: ${notes}\n`,
    );
    yield* Console.log(
      [header, ...highlights, ...(more ? [`Plus ${more} more changes.`] : [])].join("\n"),
    );
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
