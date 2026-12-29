import {
  PersonalSlackRoutineAccessResult,
  PersonalSlackStatus,
  TeamRelayError,
  type PersonalSlackAction,
  type PersonalSlackResult,
  type TeamRelayStatus,
} from "@t3tools/contracts/teamRelay";
import type { SignedHttpClient } from "@t3tools/extension-api/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const root = "/api/v1/connectors/personal/slack";
const beginPath = "/api/v1/connectors/slack/oauth/begin";
// Relay attestations bind the web origin. OAuth tickets come from the paired API issuer.
const slackIssuers = new Map([
  ["https://trusphere.trulyfreehome.com", "https://api-trusphere.trulyfreehome.com"],
  ["https://trusphere-stage.trulyfreehome.com", "https://api-trusphere-stage.trulyfreehome.com"],
]);
const envelope = <S extends Schema.Top>(data: S) =>
  Schema.Struct({ success: Schema.Literal(true), data });
const invalid = () =>
  new TeamRelayError({ reason: "failed", detail: "TruSphere returned an invalid Slack response." });

const FAILURE_DETAIL_BY_CODE = new Map<string, string>([
  ["SLACK_NOT_CONNECTED", "Connect personal Slack first."],
  ["SLACK_IDENTITY_UNLINKED", "Link your Slack account in TruSphere before connecting."],
  ["SLACK_IDENTITY_MISMATCH", "Your linked Slack account changed in TruSphere; connect again."],
  ["SLACK_TOKEN_REVOKED", "Slack ended this connection; connect again."],
  ["SLACK_SCOPES_MISMATCH", "This Slack connection has outdated permissions; connect again."],
  ["RATE_LIMITED", "Too many Slack requests; try again in a minute."],
  ["AUDIT_UNAVAILABLE", "TruSphere could not audit this Slack request; try again."],
]);

export function makePersonalSlack(
  status: Effect.Effect<TeamRelayStatus, TeamRelayError>,
  client: SignedHttpClient | undefined,
  sql: SqlClient.SqlClient | undefined,
) {
  const account = Effect.gen(function* () {
    const current = yield* status;
    if (
      !client ||
      current.state !== "connected" ||
      !current.identity?.personId.trim() ||
      !current.identity.email.trim() ||
      current.truSphereBinding?.state !== "bound"
    ) {
      return yield* new TeamRelayError({
        reason: "not-configured",
        detail: "Sign in to Ping and connect TruSphere in Settings → Ping first.",
      });
    }
    return client;
  });
  const failure = (error: {
    readonly status?: number;
    readonly reason: string;
    readonly code?: string;
  }) => {
    const mapped = error.code ? FAILURE_DETAIL_BY_CODE.get(error.code) : undefined;
    const reason =
      error.reason === "unreachable"
        ? ("unreachable" as const)
        : error.reason === "sign-in-required" || error.reason === "not-configured"
          ? ("not-configured" as const)
          : ("refused" as const);
    return new TeamRelayError({
      reason,
      detail:
        mapped ??
        (error.status === 404
          ? "Personal Slack access is unavailable on this TruSphere server."
          : reason === "not-configured"
            ? "Reconnect TruSphere in Settings → Ping."
            : reason === "unreachable"
              ? "TruSphere is unreachable right now. Try again shortly."
              : "TruSphere couldn't complete the Slack request. Try again."),
      ...(error.status === undefined ? {} : { status: error.status }),
    });
  };
  const assertOwnedPersonalBot = Effect.fn("TeamRelay.personalSlack.assertOwnedPersonalBot")(
    function* (botId: string) {
      if (!sql) return;
      const rows = yield* sql<{ readonly ok: number }>`
        SELECT 1 AS ok FROM bot
        WHERE bot_id = ${botId} AND kind = 'personal' AND owner = 'owner'
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to verify personal bot owner", { cause }),
        ),
        Effect.mapError(
          () =>
            new TeamRelayError({
              reason: "failed",
              detail: "Couldn't verify that bot on this Hub.",
            }),
        ),
      );
      if (rows.length === 0) {
        return yield* new TeamRelayError({
          reason: "refused",
          detail: "Only your own personal bots can read your Slack during routines.",
        });
      }
    },
  );
  const personalSlack = Effect.fn("TeamRelay.personalSlack")(function* (
    input: PersonalSlackAction,
  ): Effect.fn.Return<PersonalSlackResult, TeamRelayError> {
    const http = yield* account;
    if (input.action === "connect") {
      const base = yield* http.baseUrl;
      const { data } = yield* http
        .json(
          { method: "POST", path: root + "/oauth", json: {} },
          envelope(Schema.Struct({ authorizeUrl: Schema.String })),
        )
        .pipe(Effect.mapError(failure));
      const url = URL.parse(data.authorizeUrl);
      if (Option.isNone(base)) return yield* invalid();
      const origin = new URL(base.value).origin;
      if (
        !url ||
        (url.origin !== origin && url.origin !== slackIssuers.get(origin)) ||
        url.pathname !== beginPath ||
        url.username ||
        url.password ||
        url.hash ||
        url.searchParams.size !== 1 ||
        !url.searchParams.get("ticket")
      )
        return yield* invalid();
      return data;
    }
    if (input.action === "disconnect") {
      const { data } = yield* http
        .json(
          { method: "DELETE", path: root },
          envelope(Schema.Struct({ view: PersonalSlackStatus })),
        )
        .pipe(Effect.mapError(failure));
      return { ...data.view, routineBotIds: [] };
    }
    if (input.action === "setRoutineAccess") {
      yield* assertOwnedPersonalBot(input.botId);
      const { data } = yield* http
        .json(
          {
            method: "POST",
            path: root + "/routines",
            json: { botId: input.botId, on: input.enabled },
          },
          envelope(PersonalSlackRoutineAccessResult),
        )
        .pipe(Effect.mapError(failure));
      return data;
    }
    const { data } = yield* http
      .json({ method: "GET", path: root }, envelope(PersonalSlackStatus))
      .pipe(Effect.mapError(failure));
    return data;
  });
  return personalSlack;
}
