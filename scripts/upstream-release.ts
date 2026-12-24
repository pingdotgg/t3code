// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verify detached Ed25519 signatures over the exact release bytes and stream large file hashes.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type assessMerge, git, RehearsalError } from "./rehearse-upstream.ts";

type Report = Effect.Success<ReturnType<typeof assessMerge>>;
export const checks = [
  "build-and-tests",
  "client-compatibility",
  "database-upgrades",
  "backup-and-restore",
  "signed-trial",
] as const;

const key = Schema.String.check(Schema.isPattern(/^302a300506032b6570032100[0-9a-f]{64}$/));
const policy = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      stable: Schema.String,
      verifier: key,
      owner: key,
      automatic: Schema.Array(Schema.String),
    }),
  ),
  { onExcessProperty: "error" },
);
const catalog = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export function translationCorrection(before: string, after: string) {
  const a = catalog(before);
  const b = catalog(after);
  if (a._tag === "None" || b._tag === "None") return false;
  const keys = Object.keys(a.value);
  if (!keys.length || keys.length !== Object.keys(b.value).length) return false;
  let changed = false;
  for (const id of keys) {
    if (!Object.hasOwn(b.value, id)) return false;
    const old = a.value[id];
    const next = b.value[id];
    if (JSON.stringify(old) === JSON.stringify(next)) continue;
    if (!/^[0-9a-f]{16}$/.test(id)) return false;
    for (const text of [old, next]) {
      if (
        typeof text !== "string" ||
        !/^[\p{L}\p{M}\p{N} ,.!?'’…-]{1,160}$/u.test(text) ||
        !text.trim()
      )
        return false;
    }
    changed = true;
  }
  return changed;
}

export function statement(
  report: Pick<Report, "stable" | "t4" | "upstream" | "tree">,
  digest: string,
) {
  return (
    [
      "T4-release-v1",
      report.stable,
      report.t4,
      report.upstream,
      report.tree,
      digest,
      ...checks,
    ].join("\n") + "\n"
  );
}

function validSignature(key: string, signature: string, message: string) {
  if (!/^[0-9a-f]{128}$/.test(signature)) return false;
  return NodeCrypto.verify(
    null,
    Buffer.from(message),
    {
      key: Buffer.from(key, "hex"),
      format: "der",
      type: "spki",
    },
    Buffer.from(signature, "hex"),
  );
}

const failure = (message: string) => new RehearsalError({ message });

// Only called with a freshly computed merge. Candidate files never supply the classification.
export const publishVerified = Effect.fn("upstreamRelease.publishVerified")(function* (
  dir: string,
  report: Report,
  channel: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paused = path.join(channel, "paused");
  if (
    report.assessment === "blocked" ||
    report.conflicts.length ||
    report.migrationCollisions.length
  )
    return yield* failure("A blocked merge cannot be published.");
  if (yield* fs.exists(paused)) return { release: "paused" } as const;
  const policyPath = path.join(channel, "policy.json");
  const config = yield* fs.readFileString(policyPath);
  const rules = yield* policy(config);
  if (rules.stable !== report.stable || rules.owner === rules.verifier)
    return yield* failure("Check the approved stable baseline and distinct release keys.");
  const releases = path.join(channel, "releases");
  yield* fs.makeDirectory(releases, { recursive: true, mode: 0o700 });
  // One successor per baseline. A racing or stale timer cannot replace a nonempty directory.
  const target = path.join(releases, report.stable);
  if (yield* fs.exists(target)) return { release: "baseline-used" } as const;
  const files = report.changes.translations;
  let automatic =
    report.assessment === "translation-only" &&
    report.resolved.length === 0 &&
    files.length > 0 &&
    files.length === report.changedPaths &&
    files.every((name) => rules.automatic.includes(name));
  if (automatic) {
    for (const name of files) {
      const blob = (tree: string) => git(dir, ["cat-file", "blob", tree + ":" + name]);
      if (
        !translationCorrection(
          (yield* blob(report.stable)).stdout,
          (yield* blob(report.tree)).stdout,
        )
      ) {
        automatic = false;
        break;
      }
    }
  }
  const source = path.join(channel, "verified", report.tree);
  const signatureFile = path.join(source, "checks.sig");
  if (!(yield* fs.exists(signatureFile))) return { release: "awaiting-checks", automatic } as const;
  const tmp = yield* fs.makeTempDirectoryScoped({ directory: releases, prefix: ".trial-" });
  const dest = path.join(tmp, "ready");
  yield* fs.makeDirectory(dest, { mode: 0o700 });
  const bundle = path.join(dest, "bundle");
  yield* fs.copyFile(path.join(source, "bundle"), bundle);
  if ((yield* fs.stat(bundle)).size === 0n) return yield* failure("Empty release bundle.");
  const hash = NodeCrypto.createHash("sha256");
  yield* fs.stream(bundle).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        hash.update(chunk);
      }),
    ),
  );
  const digest = hash.digest("hex");
  const body = statement(report, digest);
  const verified = (yield* fs.readFileString(signatureFile)).trim();
  if (!validSignature(rules.verifier, verified, "verified\n" + body))
    return yield* failure("The check signature does not match the staged build.");
  const ownerFile = path.join(channel, "approvals", digest + ".sig");
  if (!automatic && !(yield* fs.exists(ownerFile)))
    return { release: "owner-review", digest, automatic } as const;
  const approval = automatic ? null : (yield* fs.readFileString(ownerFile)).trim();
  if (approval !== null && !validSignature(rules.owner, approval, "approved\n" + body))
    return yield* failure("Owner approval does not match this exact build.");
  yield* fs.writeFileString(
    path.join(dest, "release.json"),
    yield* encode({ body, digest, verified, approval, automatic }),
  );
  if (
    config !== (yield* fs.readFileString(policyPath)) ||
    verified !== (yield* fs.readFileString(signatureFile)).trim() ||
    (approval !== null && approval !== (yield* fs.readFileString(ownerFile)).trim())
  )
    return yield* failure("Release inputs changed. Stage again.");
  if (yield* fs.exists(paused)) return { release: "paused" } as const;
  yield* fs.rename(dest, target);
  return { release: "published", digest, automatic } as const;
}, Effect.scoped);
