import { ServerMigrationError, type ServerMigrateTrackInput } from "@t3tools/contracts/migration";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { isAkCodeServer } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { managedUpdatesDenial } from "../contractLabels.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { currentSession, requestInSession, subscribe } from "../rpc/client.ts";

// T3 launches terminals in their own systemd scopes. Check process ancestry
// against the user unit instead of assuming the PTY shares its cgroup.
const checkService = [
  "set -eu",
  "pid=$(systemctl --user show t3code.service -p MainPID --value) || exit 41",
  'test "$pid" -gt 1 || exit 41',
  "ancestor=$PPID",
  'while (( ancestor > 1 && ancestor != pid )); do ancestor=$(sed -n "s/^PPid:[[:space:]]*//p" "/proc/$ancestor/status") || exit 41; done',
  'test "$ancestor" = "$pid" || exit 41',
  'base=$(tr "\\0" "\\n" < "/proc/$pid/environ" | sed -n "s/^T3CODE_HOME=//p")',
  'test -d "$base/runtime" || exit 41',
  'exec systemd-run --user --quiet --wait --collect --unit=akcode-migration --setenv="T3CODE_HOME=$base" /bin/bash -c "$1"',
].join("; ");

const install = [
  "set -euo pipefail",
  "umask 077",
  'case "$(uname -m)" in x86_64) arch=x64;; aarch64) arch=arm64;; *) exit 42;; esac',
  'mkdir -p "$T3CODE_HOME/runtime"',
  'tmp=$(mktemp -d "$T3CODE_HOME/runtime/ak-migrate.XXXXXXXX")',
  'trap "rm -rf -- \\"\\$tmp\\"" EXIT',
  'cd "$tmp"',
  "repo=https://github.com/akshaynexus/akcode/releases",
  'curl --disable --proto =https -fsSL --max-time 60 "$repo/latest/download/SHA256SUMS" -o sums',
  'line=$(grep -E "^[a-f0-9]{64}  t3-[0-9]+[.][0-9]+[.][0-9]+-linux-$arch[.]tar[.]gz$" sums) || exit 42',
  'read -r digest archive <<< "$line"',
  "version=${archive#t3-}",
  "version=${version%-linux-*}",
  // Older releases still put AK-only migrations in the shared T3 ledger.
  'case "$version" in 0.*|1.0.0) exit 43;; esac',
  'curl --disable --proto =https -fsSL --max-time 600 "$repo/download/personal-$version/$archive" -o "$archive"',
  'echo "$digest  $archive" | sha256sum -c -',
  'tar -xzf "$archive"',
  "unset T3CODE_RELEASE_BASE_URL GH_TOKEN GITHUB_TOKEN",
  '"./t3-linux-$arch/t3" update "$version" --pinned --yes',
].join("; ");

// systemd expands $VAR and ${...} in service arguments before Bash sees them.
const linuxMigrationCommand = `exec /bin/bash -c '${checkService}' _ '${install.replaceAll("$", () => "$$")}'\r`;

function migrationFailure(detail: string) {
  return new ServerMigrationError({ operation: "migrate-track", detail });
}

export const migrateConnectedHost = Effect.fn("migrateConnectedHost")(function* (
  input: ServerMigrateTrackInput,
) {
  const session = yield* currentSession();
  if (input.track === "t3code")
    return yield* requestInSession(session, WS_METHODS.serverMigrateTrack, input);
  const { environment, managedPolicy } = yield* requestInSession(
    session,
    WS_METHODS.serverGetConfig,
    {},
  ).pipe(Effect.mapError((error) => migrationFailure(error.message)));
  if (isAkCodeServer(environment) || environment.platform?.os !== "linux") {
    return yield* requestInSession(session, WS_METHODS.serverMigrateTrack, input);
  }

  const denial = managedUpdatesDenial(managedPolicy);
  if (denial) return yield* migrationFailure(denial);
  const supervisor = yield* EnvironmentSupervisor;
  const threadId = "akcode-migration-" + String(yield* Random.nextInt);
  const terminal = { threadId, terminalId: "install" };
  const open = yield* requestInSession(session, WS_METHODS.terminalOpen, {
    ...terminal,
    cwd: "/",
  }).pipe(Effect.mapError((error) => migrationFailure(error.message)));
  const bootstrap = Effect.gen(function* () {
    if (open.pid === null || open.status !== "running" || !open.supportsConditionalWrites)
      return yield* migrationFailure("Could not start the migration terminal.");
    yield* requestInSession(session, WS_METHODS.terminalWrite, {
      ...terminal,
      expectedPid: open.pid,
      data: linuxMigrationCommand,
    });
    const failed = subscribe(WS_METHODS.terminalObserve, terminal).pipe(
      Stream.map((event) => {
        if (event.type === "error") return -1;
        if (event.type === "exited") return event.exitCode;
        if (event.type !== "snapshot") return null;
        if (event.snapshot.status === "error") return -1;
        return event.snapshot.status === "exited" ? event.snapshot.exitCode : null;
      }),
      Stream.filter((code) => code !== null && code !== 0),
      Stream.runHead,
      Effect.catch(() => Effect.never),
      Effect.flatMap((result) => {
        // The normal restart can end the stream before the new socket is ready.
        if (Option.isNone(result)) return Effect.never;
        const detail =
          result.value === 41
            ? "This host must be running the t3code.service systemd user unit."
            : result.value === 42
              ? "No compatible AK Code release was found for this Linux architecture."
              : result.value === 43
                ? "This AK Code release uses incompatible database migrations. Update the release before switching."
                : "Install failed. Check access to GitHub and the akcode-migration user service log.";
        return Effect.fail(migrationFailure(detail));
      }),
    );
    const reconnect = SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter((value) => Option.isSome(value) && value.value !== session),
      Stream.runHead,
      Effect.andThen(currentSession()),
    );
    const next = yield* Effect.raceFirst(reconnect, failed).pipe(Effect.timeout("15 minutes"));
    const config = yield* requestInSession(next, WS_METHODS.serverGetConfig, {});
    if (!isAkCodeServer(config.environment))
      return yield* migrationFailure("The service reconnected without switching to AK Code.");
    return next;
  });
  const next = yield* bootstrap.pipe(
    Effect.mapError((error) => migrationFailure(error.message)),
    Effect.ensuring(
      requestInSession(session, WS_METHODS.terminalClose, {
        ...terminal,
        deleteHistory: true,
      }).pipe(Effect.timeout("3 seconds"), Effect.ignore),
    ),
  );
  return yield* requestInSession(next, WS_METHODS.serverMigrateTrack, input);
});
