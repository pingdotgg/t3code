import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import {
  isAtomCommandInterrupted,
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
import { getLocale, part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import { findEnvironmentUpdate } from "./environment-maintenance";

const RELEASE_LOOKUP_TIMEOUT_MS = 20_000;

/** Whether any server is updating, also when this page didn't start it. */
const serverUpdatingAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].some(
    (environmentId) => get(serverEnvironment.updateStateAtom(environmentId)).status === "running",
  ),
).pipe(Atom.withLabel("mobile:server-updating"));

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
).pipe(Atom.withLabel("mobile:updatable-machines"));
const updatesKeyAtom = Atom.map(machinesAtom, serverUpdatesKey);
const readMachines = () => appAtomRegistry.get(machinesAtom);

const findUpdate = (version: string) =>
  findEnvironmentUpdate(version, AbortSignal.timeout(RELEASE_LOOKUP_TIMEOUT_MS));

const NO_UPDATES: { readonly plan: ReadonlyArray<ServerUpdatePlanEntry> } = { plan: [] };

/** Looks for updates while a page shows them, and again once a server could answer differently. */
const serverUpdatesAtom = Atom.make((get) => {
  get(updatesKeyAtom);
  return Effect.promise(() =>
    // A failed look says nothing here: the list only speaks up when a server is behind.
    findServerUpdates(readMachines(), { findUpdate, errorText: () => "" }),
  );
}).pipe(Atom.withLabel("mobile:server-updates"));

/** Looks again, also after a look that failed. */
export const refreshServerUpdates = () => {
  appAtomRegistry.refresh(serverUpdatesAtom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, serverUpdatesAtom, { suspendOnWaiting: true }),
  );
};

/** Says that servers are behind, and updates them all after asking once. Otherwise nothing. */
export function UpdateAllServersSection() {
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
  const updateServer = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  const updating = useAtomValue(serverUpdatingAtom);
  const { plan } = AsyncResult.getOrElse(useAtomValue(serverUpdatesAtom), () => NO_UPDATES);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [result, setResult] = useState<UpdateServersResult | null>(null);

  const errorText = (error: unknown) =>
    errorDisplayMessage(error, m) ?? gt`The action could not be completed. Try again.`;
  const run = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setResult(null);
    const next = await updateServers(
      readMachines(),
      {
        findUpdate,
        confirm: (servers) =>
          new Promise((resolve) => {
            const names = formatConjunctionList(
              servers.map(({ label }) => label),
              getLocale(),
              m,
            );
            const count = servers.length;
            void Dialog.confirm({
              title: gt`${plural(
                { count },
                {
                  one: part`Update ${{ count }} server?`,
                  other: part`Update ${{ count }} servers?`,
                },
              )}`,
              message: gt`This restarts ${{ product: "base-layer" }} on ${{ names }}. Running threads may be interrupted.`,
              confirmText: gt({ context: "verb, install an update" })`Update`,
              onConfirm: () => resolve(true),
              onCancel: () => resolve(false),
            });
          }),
        runningVersion: (environmentId) =>
          appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment
            .serverVersion,
        update: async ({ environmentId, targetVersion }) => {
          const updated = await updateServer({ environmentId, input: { targetVersion } });
          return updated._tag === "Success"
            ? null
            : isAtomCommandInterrupted(updated)
              ? gt`The update was interrupted.`
              : errorText(squashAtomCommandFailure(updated));
        },
        errorText,
      },
      m,
    );
    runningRef.current = false;
    setRunning(false);
    setResult(next);
  };

  const text = result === null ? null : updateServersResultText(result, m);
  const problem = text?.problem ?? null;
  const offer = serverUpdatesText(plan, m);
  const busy = running || updating;
  if (offer === null && text === null && !busy) return null;
  return (
    <SettingsSection footer={text?.summary ?? undefined}>
      {busy ? (
        <ListActionRow
          icon="arrow.up.circle"
          label={gt`Updating servers…`}
          loading
          onPress={() => {}}
        />
      ) : problem !== null && text !== null ? (
        <ListRow
          icon="arrow.up.circle"
          label={problem}
          tone="danger"
          oneLine
          onPress={() => showReason(problem, text.details, () => void run())}
        />
      ) : offer === null ? null : (
        <ListRowLayout
          icon="arrow.up.circle"
          label={offer.title}
          description={offer.line ?? undefined}
          oneLine
          accessory={
            <Button label={gt`Update all`} tone="text" size="compact" onPress={() => void run()} />
          }
        />
      )}
    </SettingsSection>
  );
}
