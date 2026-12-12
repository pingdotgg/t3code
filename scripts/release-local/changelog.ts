#!/usr/bin/env node

import * as NodeOS from "node:os";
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
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdin = input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(input));
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { stdin, stderr: "inherit", cwd }),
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
    range,
    full: lines.join("\n"),
    highlights,
    more,
    link: `https://github.com/colechristini/t3code/${link}`,
  };
});

const describePrompt = (release: string, commits: string) => `\
You write the release notes for S3 Code ${release}. S3 Code is a fork of T3 Code, a GUI for coding
agents (Claude Code, Codex and others) with desktop, web and iOS apps and a server people run on
their own machines; S3 Connect is its remote-access service. The notes go out by email to S3
Connect users and are published with the update.

Using the commits below (newest first), write:
- One or two sentences summing up what this release means for users.
- Then the user-visible changes, grouped under short plain-text headings that end with a colon,
  such as "New:", "Improved:", "Fixed:", or areas like "Mobile:" and "Desktop:". Under each
  heading, write bullets that start with "- ". Each bullet is one or two full sentences that say
  what changed and why it matters to someone using the app. Merge related commits into one bullet.
- Leave out tests, CI, refactors, release tooling and docs unless users would notice them.

Plain text only: no Markdown headings, bold, links or code formatting. At most 3000 characters.
Reply with the notes only, nothing before or after them.

Commits:
${commits}`;

// Best effort: the plain list still ships if no agent CLI is signed in on this machine.
// A launchd runner can't refresh claude's keychain sign-in (CLAUDE_CODE_OAUTH_TOKEN works);
// codex keeps its sign-in in a file, so it is the fallback.
const describe = Effect.fn("changelog.describe")(function* (release: string, range: string[]) {
  const fs = yield* FileSystem.FileSystem;
  const commits = (yield* git("log", "--no-merges", "--format=* %s%n%n%b", ...range, "--")).slice(
    0,
    150_000,
  );
  const prompt = describePrompt(release, commits);
  // Outside the repo, so its agent instructions don't load.
  const cwd = NodeOS.tmpdir();
  const claude = readOutput(
    "claude",
    [
      "-p",
      "--model",
      "claude-sonnet-5-5",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ],
    prompt,
    cwd,
  );
  const last = `${cwd}/s3-release-notes-${process.pid}.txt`;
  const codex = readOutput(
    "codex",
    ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-o", last, "-"],
    prompt,
    cwd,
  ).pipe(
    Effect.andThen(fs.readFileString(last)),
    Effect.ensuring(fs.remove(last).pipe(Effect.ignore)),
  );
  const summary = (yield* claude.pipe(
    Effect.timeout("5 minutes"),
    Effect.tapError((error) => Console.error(`claude could not write the notes: ${error}`)),
    Effect.catch(() => codex.pipe(Effect.timeout("5 minutes"))),
  )).trim();
  if (!summary || summary.length > 6000)
    return yield* new ReleaseNotesError({ message: `Unusable summary (${summary.length} chars)` });
  return summary;
});

const command = Command.make(
  "changelog",
  {
    release: Flag.String("release"),
    previous: Flag.String("previous").pipe(Flag.withDefault("")),
    output: Flag.String("output"),
    describe: Flag.Boolean("describe"),
  },
  Effect.fn("changelog.write")(function* ({ release, previous, output, describe: wanted }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { sha, range, full, highlights, more, link } = yield* generateChangelog(previous, false);
    const header = `S3 Code ${release}`;
    const summary = wanted
      ? yield* describe(release, range).pipe(
          Effect.tapError((error) =>
            Console.error(`warning: no descriptive release notes, using the commit list: ${error}`),
          ),
          Effect.orElseSucceed(() => ""),
        )
      : "";
    // The desktop updater takes the last eight bullets and displays them in reverse order.
    const notes = yield* encodeNotes(highlights.toReversed().join("\n"));
    yield* fs.writeFileString(
      path.join(output, "changelog.txt"),
      summary
        ? `${header}\n\n${summary}\n\nEvery change:\n${full}\n\n${link}\n`
        : `${header}\n\n${full}\n\n${link}\n`,
    );
    yield* fs.writeFileString(
      path.join(output, "notes.yml"),
      `\nreleaseCommit: ${sha}\nreleaseNotes: ${notes}\n`,
    );
    yield* Console.log(
      summary
        ? `${header}\n\n${summary}`
        : [header, ...highlights, ...(more ? [`Plus ${more} more changes.`] : [])].join("\n"),
    );
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
