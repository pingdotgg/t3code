import { KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag, GlobalFlag } from "effect/cli";

import { authLocationFlags, resolveCliAuthConfig } from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as KinEnabled from "../KinEnabled.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import { isOrgOwner } from "../lead/orgState.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { formatMoney } from "../work/money.ts";
import { announceToServer, cliChanges } from "./announce.ts";
import type { UndoReport } from "../work/importUndo.ts";
import * as KinImport from "../work/KinImport.ts";
import * as KinRecords from "../work/KinRecords.ts";

class KinImportCliError extends Schema.TaggedError<KinImportCliError>()("KinImportCliError", {
  message: Schema.String,
}) {}
const isCliError = Schema.is(KinImportCliError);
const encodeReport = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The org's owner: the one person whose agents these are, or the one asked for. */
const ownerOf = Effect.fn("kin.import.owner")(function* (
  orgId: KinOrgId,
  asked: Option.Option<KinPersonId>,
) {
  const sql = yield* SqlClient.SqlClient;
  const candidates = Option.isSome(asked)
    ? [asked.value]
    : (yield* sql<{ personId: string }>`SELECT DISTINCT owner_person_id AS "personId"
          FROM kin_agents WHERE org_id = ${orgId} ORDER BY owner_person_id`).map((row) =>
        KinPersonId.make(row.personId),
      );
  const fallback = candidates.length === 0 ? [KinPersonId.make(`${orgId}-owner`)] : candidates;
  const [person] = fallback;
  if (fallback.length !== 1 || person === undefined || !(yield* isOrgOwner(orgId, person)))
    return yield* new KinImportCliError({
      message: `Avalon Flow can't tell who owns ${orgId}. Pass --person with the owner's person id.`,
    });
  return person;
});

type Counts = KinImport.ImportReport["entries"];
const counts = (name: string, one: Counts, matchedBy = "name") =>
  `${name}: ${one.create} new, ${one.unchanged} imported before, ${one.matched} matched by ${matchedBy}, ${one.changed} changed in Avalon Flow since (left alone), ${one.problems} with problems`;

const describeImport = (report: KinImport.ImportReport) =>
  [
    `${report.applied ? "Imported" : "Plan for"} batch ${report.batch}: ${report.rows} rows${report.asOf === null ? "" : `, kept up until ${report.asOf}`}.`,
    ...report.lists.map(
      (one) =>
        `List ${one.name}: ${one.action}${one.adds.length === 0 ? "" : ` (${one.adds.join(", ")})`}`,
    ),
    counts("Clients", report.clients),
    counts("Projects", report.projects),
    counts("Entries", report.entries, "key"),
    counts("Payments", report.payments),
    counts("Contacts", report.contacts),
    counts("Deals", report.deals),
    ...(report.fileProblems === 0
      ? []
      : [`Rows that don't fit the file format: ${report.fileProblems} with problems`]),
    ...(report.filled === 0 ? [] : [`Fills on records Avalon Flow already had: ${report.filled}.`]),
    ...(report.voided === 0
      ? []
      : [
          `Entries Avalon Flow already had ${report.applied ? "voided" : "to void"}: ${report.voided}.`,
        ]),
    ...report.money.map(
      (one) =>
        `Money in ${one.list}: ${one.entries} entries, ${formatMoney(one.total)}, ${formatMoney(one.paid)} paid`,
    ),
    ...report.stale.map(
      (one) =>
        `Open in ${one.list} from before ${report.asOf}: ${one.open}${one.oldest === null ? "" : `, oldest ${one.oldest}`}`,
    ),
    ...report.changed.map((one) => `Changed in Avalon Flow since: ${one.key} (${one.source})`),
    ...report.clientMatches.map((one) =>
      one.made === null
        ? `Client ${one.source} (${one.name}) is ${one.key}, matched by name.`
        : `Client ${one.source} (${one.name}) isn't ${one.key}: its ${report.taxIdLabel} differs, so it is a new client, ${one.made}.`,
    ),
    ...report.entryMatches.map((one) => {
      const parts = [
        ...(one.fields.length === 0 ? [] : [`fills ${one.fields.join(", ")}`]),
        ...(one.void === undefined ? [] : [one.void === "voids" ? "voids" : "already voided"]),
      ];
      return `${one.key}: ${parts.length === 0 ? "nothing to fill" : parts.join(", ")}`;
    }),
    ...report.problems.map(
      (one) =>
        `Problem${one.line === null ? "" : ` on line ${one.line}`} (${one.kind}${one.source === null ? "" : ` ${one.source}`}): ${one.reason}`,
    ),
    ...(report.more === 0 ? [] : [`And ${report.more} more.`]),
  ].join("\n");

const describeUndo = (report: UndoReport) =>
  [
    `${report.applied ? "Undid" : "Undo plan for"} batch ${report.batch}: ${report.removes.entries} entries, ${report.removes.payments} payments, ${report.removes.contacts} contacts, ${report.removes.deals} deals, ${report.removes.clients} clients and ${report.removes.projects} projects ${report.applied ? "removed" : "to remove"}.`,
    ...(report.restored === 0
      ? []
      : [
          `Fields and notes it filled on ${report.restored} existing records ${report.applied ? "emptied" : "to empty"} again.`,
        ]),
    ...(report.unvoided === 0
      ? []
      : [
          `Entries it voided ${report.applied ? "brought back" : "to bring back"}: ${report.unvoided}.`,
        ]),
    `Changed since import: ${report.changed.length}${report.changed.length === 0 ? "" : ` (${report.changed.join(", ")})`}, ${report.includeChanged ? "removed with the rest." : "left as they are. Add --include-changed to remove them too."}`,
    ...report.kept.map((one) => `Kept ${one.key}: ${one.reason}.`),
    ...report.lists.map((one) =>
      one.action === "remove"
        ? `List ${one.list}: ${report.applied ? "removed" : "to remove"}, nothing else is on it.`
        : `List ${one.list}: kept, ${one.entries} other entries are on it.`,
    ),
    ...(report.lists.some((one) => one.action === "keep") || report.lists.length === 0
      ? ["Numbering on lists that stay doesn't go back, so no number is issued twice."]
      : []),
  ].join("\n");

export const importCommand = Command.make("import", {
  ...authLocationFlags,
  file: Flag.String("file").pipe(
    Flag.withDescription("A kin-import file (JSON Lines) on this host. See the moving-in guide."),
    Flag.optional,
  ),
  undo: Flag.String("undo").pipe(
    Flag.withDescription("Take away what the batch with this name imported."),
    Flag.optional,
  ),
  apply: Flag.Boolean("apply").pipe(
    Flag.withDescription("Do it. Without it, Avalon Flow only reports what it would do."),
    Flag.withDefault(false),
  ),
  includeChanged: Flag.Boolean("include-changed").pipe(
    Flag.withDescription(
      "With --undo, also remove imported entries and empty matched entry fills changed since.",
    ),
    Flag.withDefault(false),
  ),
  org: Flag.String("org").pipe(
    Flag.withSchema(KinOrgId),
    Flag.withDefault(KinOrgId.make("kin-default")),
  ),
  person: Flag.String("person").pipe(
    Flag.withSchema(KinPersonId),
    Flag.withDescription("The owner's person id, when Avalon Flow can't tell it from the org."),
    Flag.optional,
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the report as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Move records from another system into this host's Avalon Flow, or undo an import. Plans unless --apply is given; a rerun adds only what is new.",
  ),
  Command.withHandler(
    Effect.fn("kin.import.run")(
      function* (flags) {
        const kin = yield* KinEnabled.KinEnabled.pipe(Effect.provide(KinEnabled.layer));
        if (!kin.enabled)
          return yield* new KinImportCliError({
            message:
              "Avalon Flow is off on this host. Run with KIN_ENABLED=true, as the server does.",
          });
        if (Option.isSome(flags.file) === Option.isSome(flags.undo))
          return yield* new KinImportCliError({
            message: "Give --file to import, or --undo <batch> to take an import away.",
          });
        const logLevel = yield* GlobalFlag.LogLevel;
        const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
        const progress: KinImport.Progress = (done, of) =>
          done % 5_000 === 0 || done === of ? Console.error(`${done} of ${of} rows`) : Effect.void;
        const changes = cliChanges();
        const report = yield* Effect.gen(function* () {
          const owner = yield* ownerOf(flags.org, flags.person);
          const imports = yield* KinImport.KinImport;
          if (Option.isSome(flags.undo)) {
            const undone = yield* imports.undo(flags.org, owner, flags.undo.value, {
              apply: flags.apply,
              includeChanged: flags.includeChanged,
            });
            if (undone.applied) changes.records(flags.org);
            return flags.json ? encodeReport(undone) : describeUndo(undone);
          }
          const lines = imports.fromFile(Option.getOrElse(flags.file, () => ""));
          const done = yield* (flags.apply ? imports.apply : imports.plan)(
            flags.org,
            owner,
            lines,
            { progress },
          );
          if (done.applied) changes.records(flags.org);
          return flags.json ? encodeReport(done) : describeImport(done);
        }).pipe(
          Effect.provide(
            KinImport.layer.pipe(
              Layer.provideMerge(KinRecords.layer),
              Layer.provideMerge(KinEventQueue.layer),
              Layer.provideMerge(KinPersistence.layer),
              Layer.provideMerge(SqlitePersistence.layerConfig),
              Layer.provideMerge(ServerConfig.layer(config)),
              Layer.provide(changes.layer),
              Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
            ),
          ),
        );
        yield* announceToServer(config, changes.all());
        yield* Console.log(report);
      },
      Effect.tapError((error) =>
        isCliError(error) || error._tag === "KinChatError"
          ? Console.error(error.message)
          : Effect.void,
      ),
    ),
  ),
);
