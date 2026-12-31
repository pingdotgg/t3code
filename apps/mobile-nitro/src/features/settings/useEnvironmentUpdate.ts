import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentUpdateCheck,
  environmentUpdateView,
} from "@t3tools/client-runtime/environment-page";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { sessionPermissionsUnavailableMessage } from "@t3tools/shared/authScopeOptions";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  describeOutdatedServer,
  environmentSession,
  serverEnvironment,
  updateOutdatedServer,
} from "../../state/server.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { checkEnvironmentUpdate } from "./environmentUpdate.ts";
import { showReason } from "./ProblemRow.tsx";

const failureText = (result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>) =>
  errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
  mNow(msg("The action could not be completed. Try again."));

/** An environment's T3 Code version. Looks for a newer one once, when the page opens. */
export function useEnvironmentUpdate(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly outdated: boolean;
}) {
  const { environmentId, connected, outdated } = input;
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const update = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const failed = AsyncResult.isFailure(sessionResult);
  const allowed =
    !failed &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope);
  const [check, setCheck] = useState<EnvironmentUpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const busy = useRef(false);

  const runCheck = async () => {
    const known = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment
      .serverVersion;
    if (busy.current) return;
    busy.current = true;
    setChecking(true);
    setCheckError(null);
    // A server this old only says its version when asked for an update.
    const described =
      outdated || known === undefined
        ? await runAtomCommand(appAtomRegistry, describeOutdatedServer, environmentId, {
            reportFailure: false,
          })
        : null;
    const fromVersion = described?._tag === "Success" ? described.value.serverVersion : known;
    const found =
      described?._tag === "Failure" || fromVersion === undefined
        ? described
        : await runAtomCommand(appAtomRegistry, checkEnvironmentUpdate, fromVersion, {
            reportFailure: false,
          });
    busy.current = false;
    setChecking(false);
    if (found?._tag === "Failure") {
      if (!isAtomCommandInterrupted(found)) setCheckError(failureText(found));
    } else if (fromVersion !== undefined && found !== null) {
      setCheck({ fromVersion, targetVersion: found.value as string | null });
    }
  };

  const install = async (targetVersion: string) => {
    if (busy.current) return;
    const desktop = config?.environment.capabilities.serverSelfUpdate === "desktop-managed";
    const confirmed = await confirmAlert({
      title: m(msg`Update ${{ environment: input.label }}?`),
      message:
        desktop && !outdated
          ? m(
              msg`Install ${{ product: "base-layer" }} ${{ version: targetVersion }}. The desktop app will close and relaunch. Running threads may be interrupted.`,
            )
          : m(
              msg`Install ${{ product: "base-layer" }} ${{ version: targetVersion }}. The server will restart and reconnect. Running threads may be interrupted.`,
            ),
      confirmTitle: m(msg({ context: "verb, install an update" })`Update`),
    });
    if (!confirmed || busy.current) return;
    busy.current = true;
    const result = outdated
      ? await runAtomCommand(
          appAtomRegistry,
          updateOutdatedServer,
          { environmentId, input: { targetVersion }, fromVersion: check?.fromVersion ?? "" },
          { reportFailure: false },
        )
      : await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateServer,
          { environmentId, input: { targetVersion } },
          { reportFailure: false },
        );
    busy.current = false;
    if (result._tag === "Success") setCheck({ fromVersion: targetVersion, targetVersion: null });
    else if (!isAtomCommandInterrupted(result)) {
      void showReason(
        mNow(msg("Not updated")),
        failureText(result),
        () => void install(targetVersion),
      );
    }
  };

  const accessNote =
    outdated || allowed || !connected
      ? null
      : failed || session === null || !session.authenticated
        ? sessionPermissionsUnavailableMessage(
            { connected, failed, rejected: !failed && session?.authenticated === false },
            m,
          )
        : m(msg("This connection does not have permission to manage the environment."));
  const mayCheck =
    outdated ||
    (connected &&
      allowed &&
      config !== null &&
      managedUpdatesDenial(config.managedPolicy, m) === undefined);
  const checkOnce = useEffectEvent(() => void runCheck());
  const checked = useRef(false);
  // Looks for an update once, as soon as the open page's connection allows it.
  useEffect(() => {
    if (!mayCheck || checked.current) return;
    checked.current = true;
    checkOnce();
  }, [mayCheck]);

  return {
    view: environmentUpdateView(
      { config, connected, outdated, check, checking, checkError, update, accessNote },
      m,
    ),
    check: mayCheck ? () => void runCheck() : undefined,
    install,
  };
}
