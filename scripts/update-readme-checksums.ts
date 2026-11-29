#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

export class Sha256SumsParseError extends Schema.TaggedError<Sha256SumsParseError>()(
  "Sha256SumsParseError",
  { line: Schema.String },
) {
  override get message(): string {
    return `Cannot parse SHA256SUMS line: '${this.line}'.`;
  }
}

export class ReadmeChecksumMarkersMissingError extends Schema.TaggedError<ReadmeChecksumMarkersMissingError>()(
  "ReadmeChecksumMarkersMissingError",
  { filePath: Schema.String },
) {
  override get message(): string {
    return `Checksum markers are missing from '${this.filePath}'; add <!-- release-checksums:start --> and <!-- release-checksums:end --> first.`;
  }
}

export class ReadmeChecksumsIoError extends Schema.TaggedError<ReadmeChecksumsIoError>()(
  "ReadmeChecksumsIoError",
  {
    operation: Schema.Literals(["read", "write"]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} '${this.filePath}'.`;
  }
}

export const CHECKSUMS_START_MARKER = "<!-- release-checksums:start -->";
export const CHECKSUMS_END_MARKER = "<!-- release-checksums:end -->";

export interface ChecksumEntry {
  readonly file: string;
  readonly sha256: string;
}

export const parseSha256Sums = (text: string): ReadonlyArray<ChecksumEntry> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line);
      if (!match) {
        throw new Sha256SumsParseError({ line });
      }
      const sha256 = match[1];
      const file = match[2];
      if (sha256 === undefined || file === undefined) {
        throw new Sha256SumsParseError({ line });
      }
      return { sha256, file: file.trim() };
    });

export function renderChecksumSection(
  version: string,
  entries: ReadonlyArray<ChecksumEntry>,
): string {
  const installer = entries.find((entry) => entry.file.endsWith(".exe"));
  const macDmg =
    entries.find((entry) => entry.file.endsWith("-arm64.dmg")) ??
    entries.find((entry) => entry.file.endsWith(".dmg"));
  const rows = entries.map((entry) => `| \`${entry.file}\` | \`${entry.sha256}\` |`).join("\n");
  const lines = [
    `### v${version}`,
    "",
    "| File | SHA-256 |",
    "| --- | --- |",
    rows,
    "",
    "Windows PowerShell:",
    "",
    "```powershell",
    installer
      ? `Get-FileHash .\\${installer.file} -Algorithm SHA256`
      : "Get-FileHash .\\<downloaded-file> -Algorithm SHA256",
    "```",
    "",
    ...(macDmg
      ? [
          "macOS:",
          "",
          "```bash",
          `grep '${macDmg.file}' SHA256SUMS | shasum -a 256 -c -`,
          "```",
          "",
        ]
      : []),
    "Linux:",
    "",
    "```bash",
    "sha256sum -c SHA256SUMS --ignore-missing",
    "```",
  ];
  return lines.join("\n");
}

export function rewriteChecksumRegion(readme: string, section: string): string {
  const start = readme.indexOf(CHECKSUMS_START_MARKER);
  const end = readme.indexOf(CHECKSUMS_END_MARKER);
  if (start === -1 || end === -1 || end < start) {
    throw new ReadmeChecksumMarkersMissingError({ filePath: "README.md" });
  }
  const before = readme.slice(0, start + CHECKSUMS_START_MARKER.length);
  const after = readme.slice(end);
  return `${before}\n${section}\n${after}`;
}

export const updateReadmeChecksums = Effect.fn("updateReadmeChecksums")(function* (
  version: string,
  sumsPath: string,
  readmePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const sumsText = yield* fs
    .readFileString(sumsPath)
    .pipe(
      Effect.mapError(
        (cause) => new ReadmeChecksumsIoError({ operation: "read", filePath: sumsPath, cause }),
      ),
    );
  const entries = parseSha256Sums(sumsText);
  if (entries.length === 0) {
    return yield* new Sha256SumsParseError({ line: "<empty file>" });
  }
  const readme = yield* fs
    .readFileString(readmePath)
    .pipe(
      Effect.mapError(
        (cause) => new ReadmeChecksumsIoError({ operation: "read", filePath: readmePath, cause }),
      ),
    );
  const next = rewriteChecksumRegion(readme, renderChecksumSection(version, entries));
  if (next === readme) {
    return { changed: false };
  }
  yield* fs
    .writeFileString(readmePath, next)
    .pipe(
      Effect.mapError(
        (cause) => new ReadmeChecksumsIoError({ operation: "write", filePath: readmePath, cause }),
      ),
    );
  return { changed: true };
});

export const updateReadmeChecksumsCommand = Command.make(
  "update-readme-checksums",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription("Release version the checksums belong to, without the leading v."),
    ),
    sums: Flag.String("sums").pipe(Flag.withDescription("Path to the release SHA256SUMS file.")),
    readme: Flag.String("readme").pipe(
      Flag.withDescription("README file to update."),
      Flag.withDefault("README.md"),
    ),
  },
  ({ version, sums, readme }) =>
    updateReadmeChecksums(version, sums, readme).pipe(
      Effect.tap(({ changed }) =>
        Console.log(
          changed
            ? `README checksums updated for v${version}.`
            : `README checksums already match v${version}.`,
        ),
      ),
    ),
).pipe(Command.withDescription("Rewrite the README release checksums section from SHA256SUMS."));

if (import.meta.main) {
  Command.run(updateReadmeChecksumsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
