import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  findServerUpdates,
  type ServerUpdatePlanEntry,
  serverUpdatesKey,
  serverUpdatesText,
  updatableMachine,
  updateServers,
  type UpdateServersResult,
  updateServersResultText,
} from "@t3tools/client-runtime/update-servers";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, part, plural } from "gt-i18n";
import { useRef, useState } from "react";

import { m, useLocale, useMessages } from "../../i18n/messages.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { checkEnvironmentUpdate } from "./environmentUpdate.ts";
import { showReason } from "./ProblemRow.tsx";

/** Whether any server is updating, also when this page didn't start it. */
const serverUpdatingAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].some(
    (environmentId) => get(serverEnvironment.updateStateAtom(environmentId)).status === "running",
  ),
).pipe(Atom.withLabel("nitro:server-updating"));

const machinesAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].map(([environmentId, presentation]) =>
    updatableMachine(presentation, {
      canMaintain: sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthEnvironmentMaintainScope,
      ),
      updateState: get(serverEnvironment.updateStateAtom(environmentId)),
    }),
  ),
).pipe(Atom.withLabel("nitro:updatable-machines"));
const updatesKeyAtom = Atom.map(machinesAtom, serverUpdatesKey);
const readMachines = () => appAtomRegistry.get(machinesAtom);

const errorText = (error: unknown) =>
  errorDisplayMessage(error, m) ?? m(msg("The action could not be completed. Try again."));

const findUpdate = async (version: string) => {
  const found = await runAtomCommand(appAtomRegistry, checkEnvironmentUpdate, version, {
    reportFailure: false,
  });
  if (found._tag === "Success") return found.value;
  throw squashAtomCommandFailure(found);
};

const NO_UPDATES: { readonly plan: ReadonlyArray<ServerUpdatePlanEntry> } = { plan: [] };

/** Looks for updates while a page shows them, and again once a server could answer differently. */
const serverUpdatesAtom = Atom.make((get) => {
  get(updatesKeyAtom);
  return Effect.promise(() => findServerUpdates(readMachines(), { findUpdate, errorText }));
}).pipe(Atom.withLabel("nitro:server-updates"));

/** Looks again, also after a look that failed. */
export const refreshServerUpdates = () => {
  appAtomRegistry.refresh(serverUpdatesAtom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, serverUpdatesAtom, { suspendOnWaiting: true }),
  );
};

/** Says that servers are behind, and updates them all after asking once. Otherwise nothing. */
export function UpdateAllServersSection() {
  const messages = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const updating = useAtomValue(serverUpdatingAtom);
  const { plan } = AsyncResult.getOrElse(useAtomValue(serverUpdatesAtom), () => NO_UPDATES);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [result, setResult] = useState<UpdateServersResult | null>(null);

  const run = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setResult(null);
    const next = await updateServers(
      readMachines(),
      {
        findUpdate,
        confirm: (servers) => {
          const names = formatConjunctionList(
            servers.map(({ label }) => label),
            locale,
            messages,
          );
          const count = servers.length;
          return confirmAlert({
            title: messages(
              msg`${plural(
                { count },
                {
                  one: part`Update ${{ count }} server?`,
                  other: part`Update ${{ count }} servers?`,
                },
              )}`,
            ),
            message: messages(
              msg`This restarts ${{ product: "base-layer" }} on ${{ names }}. Running threads may be interrupted.`,
            ),
            confirmTitle: messages(msg({ context: "verb, install an update" })`Update`),
          });
        },
        runningVersion: (environmentId) =>
          appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment
            .serverVersion,
        update: async ({ environmentId, targetVersion }) => {
          const updated = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateServer,
            { environmentId, input: { targetVersion } },
            { reportFailure: false },
          );
          return updated._tag === "Success"
            ? null
            : isAtomCommandInterrupted(updated)
              ? messages(msg("The update was interrupted."))
              : errorText(squashAtomCommandFailure(updated));
        },
        errorText,
      },
      messages,
    );
    runningRef.current = false;
    setRunning(false);
    setResult(next);
  };

  const text = result === null ? null : updateServersResultText(result, messages);
  const problem = text?.problem ?? null;
  const summary = text?.summary ?? null;
  const offer = serverUpdatesText(plan, messages);
  const busy = running || updating;
  if (offer === null && problem === null && summary === null && !busy) return null;
  return (
    <GroupedSection {...(summary === null ? {} : { footer: summary })}>
      {offer === null && problem === null && !busy ? null : (
        <GroupedRow
          icon="arrow.up.circle"
          title={busy ? messages(msg("Updating servers…")) : (problem ?? offer?.title ?? "")}
          {...(problem !== null && !busy ? { tint: theme.danger } : {})}
          {...(offer?.line == null || busy || problem !== null
            ? {}
            : { subtitle: offer.line, subtitleLines: 1 })}
          accessory={
            busy ? (
              <ActivityIndicator />
            ) : problem === null ? (
              <Button
                label={messages(msg("Update all"))}
                tone="text"
                compact
                onPress={() => void run()}
              />
            ) : undefined
          }
          {...(problem === null || busy || text === null
            ? {}
            : {
                chevron: true,
                onPress: () => void showReason(problem, text.details, () => void run()),
              })}
        />
      )}
    </GroupedSection>
  );
}
