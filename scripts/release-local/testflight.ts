#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import eas from "../../apps/mobile/eas.json" with { type: "json" };
import { usesNonExemptEncryption } from "../../apps/mobile/ios-export-compliance.ts";
import { generateChangelog, readOutput, ReleaseNotesError } from "./changelog.ts";

const app = eas.submit.slop3.ios.ascAppId;
const builds = `/v1/builds?filter[app]=${app}&filter[preReleaseVersion.platform]=IOS`;
const encodeBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const asc = Effect.fn("testflight.request")(function* (
  method: string,
  path: string,
  body?: unknown,
) {
  const input = body === undefined ? undefined : yield* encodeBody(body);
  return yield* readOutput(
    "node",
    ["scripts/release-local/asc.mjs", method, path, ...(input ? ["-"] : [])],
    input,
  );
});

const localization = Schema.Struct({
  id: Schema.String,
  attributes: Schema.Struct({
    locale: Schema.String,
    whatsNew: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
const decodePrevious = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      included: Schema.optional(Schema.Array(localization)),
    }),
  ),
);
const decodeBuilds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          attributes: Schema.Struct({
            processingState: Schema.String,
            usesNonExemptEncryption: Schema.optional(Schema.NullOr(Schema.Boolean)),
          }),
        }),
      ),
    }),
  ),
);
const decodeNotes = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Array(localization) })),
);

const waitForBuild = Effect.fn("testflight.waitForBuild")(function* (
  version: string,
  build: string,
) {
  const path = `${builds}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}&filter[version]=${encodeURIComponent(build)}`;
  for (let attempt = 0; attempt < 80; attempt++) {
    const { data } = yield* asc("GET", path).pipe(Effect.flatMap(decodeBuilds));
    const target = data[0];
    if (
      data.length > 1 ||
      (target &&
        target.attributes.processingState !== "PROCESSING" &&
        target.attributes.processingState !== "VALID")
    ) {
      return yield* new ReleaseNotesError({
        message: `Unexpected TestFlight build ${version} (${build}): ${data.length} matches, state ${target?.attributes.processingState}`,
      });
    }
    if (target?.attributes.processingState === "VALID") return target;
    yield* Effect.sleep("15 seconds");
  }
  return yield* new ReleaseNotesError({
    message: `Timed out waiting for Apple to process ${version} (${build}).`,
  });
});

const readNotes = (id: string) =>
  asc("GET", `/v1/builds/${id}/betaBuildLocalizations`).pipe(
    Effect.flatMap(decodeNotes),
    Effect.map(({ data }) => data.find((entry) => entry.attributes.locale === "en-US")),
  );

export const publishTestFlightNotes = Effect.fn("testflight.publish")(function* (
  version: string,
  build: string,
  release: string,
) {
  const target = yield* waitForBuild(version, build);
  const id = target.id;
  if (target.attributes.usesNonExemptEncryption != null) {
    return yield* new ReleaseNotesError({
      message: `Build ${version} (${build}) already has export information; refusing to edit a potentially distributed build.`,
    });
  }
  // The sync skips iOS on desktop-only releases. Use the last distributed iOS source, not the last desktop tag.
  const previous = yield* asc(
    "GET",
    `${builds}&filter[processingState]=VALID&exists[usesNonExemptEncryption]=true&sort=-uploadedDate&limit=1&include=betaBuildLocalizations`,
  ).pipe(Effect.flatMap(decodePrevious));
  const source = previous.included
    ?.find((entry) => entry.attributes.locale === "en-US")
    ?.attributes.whatsNew?.match(/(?:\.\.\.|\/commit\/)([0-9a-f]{40})$/)?.[1];
  const { link, highlights, more } = yield* generateChangelog(source ?? "", true);
  const whatsNew = [
    `S3 Code ${release || `iOS ${version} (${build})`}`,
    "",
    ...highlights,
    ...(more ? [`Plus ${more} more changes.`] : []),
    "",
    link,
  ].join("\n");
  yield* Console.log(whatsNew);
  const existing = yield* readNotes(id);
  const type = "betaBuildLocalizations";
  if (existing) {
    yield* asc("PATCH", `/v1/${type}/${existing.id}`, {
      data: { type, id: existing.id, attributes: { whatsNew } },
    });
  } else {
    yield* asc("POST", `/v1/${type}`, {
      data: {
        type,
        attributes: { locale: "en-US", whatsNew },
        relationships: { build: { data: { type: "builds", id } } },
      },
    });
  }
  const saved = yield* readNotes(id).pipe(
    Effect.repeat({
      while: (entry) => entry?.attributes.whatsNew !== whatsNew,
      times: 3,
      schedule: Schedule.spaced("2 seconds"),
    }),
  );
  if (saved?.attributes.whatsNew !== whatsNew) {
    return yield* new ReleaseNotesError({
      message: `Apple did not save What to Test for ${version} (${build}).`,
    });
  }
  // Automatic distribution can notify testers as soon as this request succeeds.
  yield* asc("PATCH", `/v1/builds/${id}`, {
    data: { type: "builds", id, attributes: { usesNonExemptEncryption } },
  });
});

const command = Command.make(
  "testflight",
  {
    version: Flag.String("app-version").pipe(Flag.withSchema(Schema.NonEmptyString)),
    build: Flag.String("build").pipe(Flag.withSchema(Schema.NonEmptyString)),
    release: Flag.String("release").pipe(Flag.withDefault("")),
  },
  ({ version, build, release }) => publishTestFlightNotes(version, build, release),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
