import { AuthAccessWriteScope } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

import {
  formatConnectDeviceList,
  formatIssuedPairingCredential,
  formatIssuedSession,
  formatPairingCredentialList,
  formatSessionList,
} from "../cliAuthFormat.ts";
import * as ServerConfig from "../config.ts";
import { type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import type {
  CreatePairingFlags,
  ListPairingsFlags,
  RevokePairingFlags,
  ListConnectDevicesFlags,
  ApproveConnectDeviceFlags,
  RevokeConnectDeviceFlags,
  IssueSessionFlags,
  ListSessionsFlags,
  RevokeSessionFlags,
} from "./authCommand.ts";

const runWithEnvironmentAuth = Effect.fn("auth.runWithEnvironmentAuth")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  run: (environmentAuth: EnvironmentAuth.EnvironmentAuth["Service"]) => Effect.Effect<A, E, R>,
  options?: {
    readonly quietLogs?: boolean;
  },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, options);
  const minimumLogLevel = options?.quietLogs ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* run(environmentAuth);
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

/** Access changes go through a running server, which applies them to its open connections. */
const changeAccess = <A, E, R, E2, R2>(change: {
  readonly viaServer: (client: RunningServer.ServerClient) => Effect.Effect<A, E, R>;
  readonly locally: Effect.Effect<A, E2, R2>;
}) => RunningServer.changeState({ scopes: [AuthAccessWriteScope], ...change });

export const createPairing = (flags: CreatePairingFlags) =>
  runWithEnvironmentAuth(
    flags,
    (environmentAuth) =>
      Effect.gen(function* () {
        const issued = yield* environmentAuth.createPairingLink({
          scopes: flags.scopes,
          subject: "one-time-token",
          ...(Option.isSome(flags.ttl) ? { ttl: flags.ttl.value } : {}),
          ...(Option.isSome(flags.label) ? { label: flags.label.value } : {}),
        });
        const output = formatIssuedPairingCredential(issued, {
          json: flags.json,
          ...(Option.isSome(flags.baseUrl) ? { baseUrl: flags.baseUrl.value.href } : {}),
        });
        yield* Console.log(output);
      }),
    {
      quietLogs: flags.json,
    },
  );

export const listPairings = (flags: ListPairingsFlags) =>
  runWithEnvironmentAuth(
    flags,
    (environmentAuth) =>
      Effect.gen(function* () {
        const pairingLinks = yield* environmentAuth.listPairingLinks({
          excludeSubjects: [EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT],
        });
        yield* Console.log(formatPairingCredentialList(pairingLinks, { json: flags.json }));
      }),
    {
      quietLogs: flags.json,
    },
  );

export const revokePairing = (flags: RevokePairingFlags) =>
  runWithEnvironmentAuth(flags, (environmentAuth) =>
    Effect.gen(function* () {
      const revoked = yield* changeAccess({
        viaServer: (client) =>
          client.auth
            .revokePairingLink({ headers: {}, payload: { id: flags.id } })
            .pipe(Effect.map((result) => result.revoked)),
        locally: environmentAuth.revokePairingLink(flags.id),
      });
      yield* Console.log(
        revoked
          ? `Revoked pairing credential ${flags.id}.\n`
          : `No active pairing credential found for ${flags.id}.\n`,
      );
    }),
  );

export const listConnectDevices = (flags: ListConnectDevicesFlags) =>
  runWithEnvironmentAuth(
    flags,
    (environmentAuth) =>
      Effect.gen(function* () {
        const waiting = (yield* environmentAuth.listPairingLinks()).flatMap((link) =>
          link.connectDeviceRequest ? [link.connectDeviceRequest] : [],
        );
        const trusted = yield* environmentAuth.listConnectDevices();
        yield* Console.log(formatConnectDeviceList({ waiting, trusted }, { json: flags.json }));
      }),
    { quietLogs: flags.json },
  );

export const approveConnectDevice = (flags: ApproveConnectDeviceFlags) =>
  runWithEnvironmentAuth(flags, (environmentAuth) =>
    Effect.gen(function* () {
      const [pairingLinkId, ...others] = yield* environmentAuth.connectRequestsShowingCode(
        flags.code,
      );
      // Two waiting devices that share a code are ambiguous; approve neither.
      const approved =
        pairingLinkId !== undefined &&
        others.length === 0 &&
        (yield* changeAccess({
          viaServer: (client) =>
            client.auth
              .approveConnectDevice({ headers: {}, payload: { pairingLinkId } })
              .pipe(Effect.map((result) => result.approved)),
          locally: environmentAuth.approveConnectDevice(pairingLinkId),
        }));
      yield* Console.log(
        approved
          ? `Approved ${flags.code}. The device connects on its next try.\n`
          : `No device waiting for approval shows ${flags.code}.\n`,
      );
    }),
  );

export const revokeConnectDevice = (flags: RevokeConnectDeviceFlags) =>
  runWithEnvironmentAuth(flags, (environmentAuth) =>
    Effect.gen(function* () {
      const [device, ...others] = yield* environmentAuth.connectDevicesShowingCode(flags.code);
      if (device === undefined) {
        return yield* Console.log(`No trusted device shows ${flags.code}.\n`);
      }
      if (others.length > 0) {
        return yield* Console.log(
          `More than one trusted device shows ${flags.code}; revoke it from a client.\n`,
        );
      }
      const { proofKeyThumbprint } = device;
      yield* changeAccess({
        viaServer: (client) =>
          client.auth
            .revokeConnectDevice({ headers: {}, payload: { proofKeyThumbprint } })
            .pipe(Effect.map((result) => result.revoked)),
        locally: environmentAuth.revokeConnectDevice(proofKeyThumbprint),
      });
      yield* Console.log(
        `Revoked ${flags.code}. If approval for new devices is off, it can connect again on its own.\n`,
      );
    }),
  );

export const issueSession = (flags: IssueSessionFlags) =>
  runWithEnvironmentAuth(
    flags,
    (environmentAuth) =>
      Effect.gen(function* () {
        const issued = yield* environmentAuth.issueSession({
          scopes: flags.scopes,
          ...(Option.isSome(flags.ttl) ? { ttl: flags.ttl.value } : {}),
          ...(Option.isSome(flags.label) ? { label: flags.label.value } : {}),
          ...(Option.isSome(flags.subject) ? { subject: flags.subject.value } : {}),
        });
        yield* Console.log(
          formatIssuedSession(issued, {
            json: flags.json,
            tokenOnly: flags.tokenOnly,
          }),
        );
      }),
    {
      quietLogs: flags.json || flags.tokenOnly,
    },
  );

export const listSessions = (flags: ListSessionsFlags) =>
  runWithEnvironmentAuth(
    flags,
    (environmentAuth) =>
      Effect.gen(function* () {
        const sessions = yield* environmentAuth.listSessions();
        yield* Console.log(formatSessionList(sessions, { json: flags.json }));
      }),
    {
      quietLogs: flags.json,
    },
  );

export const revokeSession = (flags: RevokeSessionFlags) =>
  runWithEnvironmentAuth(flags, (environmentAuth) =>
    Effect.gen(function* () {
      const revoked = yield* changeAccess({
        viaServer: (client) =>
          client.auth
            .revokeClient({ headers: {}, payload: { sessionId: flags.sessionId } })
            .pipe(Effect.map((result) => result.revoked)),
        locally: environmentAuth.revokeClient(flags.sessionId),
      });
      yield* Console.log(
        revoked
          ? `Revoked session ${flags.sessionId}.\n`
          : `No active session found for ${flags.sessionId}.\n`,
      );
    }),
  );
