import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  updatableMachine,
  updateServers,
  type UpdateServersResult,
  updateServersResultText,
} from "@t3tools/client-runtime/update-servers";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import * as Atom from "effect/reactivity/Atom";
import { getLocale, part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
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

function readMachines() {
  return [...appAtomRegistry.get(environmentPresentations.presentationsAtom)].map(
    ([environmentId, presentation]) =>
      updatableMachine(presentation, {
        canMaintain: readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope),
        updateState: appAtomRegistry.get(serverEnvironment.updateStateAtom(environmentId)),
      }),
  );
}

/** Finds and installs the newest T3 Code release on every connected server, after asking once. */
export function UpdateAllServersSection(props: { readonly connected: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
  const updateServer = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  const updating = useAtomValue(serverUpdatingAtom);
  const [checking, setChecking] = useState(false);
  const runningRef = useRef(false);
  const [result, setResult] = useState<UpdateServersResult | null>(null);

  const errorText = (error: unknown) =>
    errorDisplayMessage(error, m) ?? gt`The action could not be completed. Try again.`;
  const run = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setChecking(true);
    setResult(null);
    const next = await updateServers(
      readMachines(),
      {
        findUpdate: (version) =>
          findEnvironmentUpdate(version, AbortSignal.timeout(RELEASE_LOOKUP_TIMEOUT_MS)),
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
              message: gt`This restarts ${{ product: "T3 Code" }} on ${{ names }}. Running threads may be interrupted.`,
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
    setChecking(false);
    setResult(next);
  };

  const text = result === null ? null : updateServersResultText(result, m);
  const problem = text?.problem ?? null;
  return (
    <SettingsSection footer={text?.summary ?? undefined}>
      <ListActionRow
        icon="arrow.up.circle"
        label={
          updating
            ? gt`Updating servers…`
            : checking
              ? gt`Checking for updates…`
              : gt`Update all servers`
        }
        loading={checking || updating}
        disabled={!props.connected && problem === null}
        problem={problem ?? undefined}
        oneLine
        onPress={() => {
          if (text === null || problem === null) void run();
          else showReason(problem, text.details, props.connected ? () => void run() : undefined);
        }}
      />
    </SettingsSection>
  );
}
