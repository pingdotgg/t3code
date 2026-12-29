import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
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
import { msg, part, plural } from "gt-i18n";
import { useRef, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { confirmAlert } from "../../ui/uikit.ts";
import { ActionRow } from "./controls.tsx";
import { checkEnvironmentUpdate } from "./environmentUpdate.ts";
import { showReason } from "./ProblemRow.tsx";

/** Whether any server is updating, also when this page didn't start it. */
const serverUpdatingAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].some(
    (environmentId) => get(serverEnvironment.updateStateAtom(environmentId)).status === "running",
  ),
).pipe(Atom.withLabel("nitro:server-updating"));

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
  const m = useMessages();
  const locale = useLocale();
  const updating = useAtomValue(serverUpdatingAtom);
  const [checking, setChecking] = useState(false);
  const runningRef = useRef(false);
  const [result, setResult] = useState<UpdateServersResult | null>(null);

  const errorText = (error: unknown) =>
    errorDisplayMessage(error, m) ?? m(msg("The action could not be completed. Try again."));
  const run = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setChecking(true);
    setResult(null);
    const next = await updateServers(
      readMachines(),
      {
        findUpdate: async (version) => {
          const found = await runAtomCommand(appAtomRegistry, checkEnvironmentUpdate, version, {
            reportFailure: false,
          });
          if (found._tag === "Success") return found.value;
          throw squashAtomCommandFailure(found);
        },
        confirm: (servers) => {
          const names = formatConjunctionList(
            servers.map(({ label }) => label),
            locale,
            m,
          );
          const count = servers.length;
          return confirmAlert({
            title: m(
              msg`${plural(
                { count },
                {
                  one: part`Update ${{ count }} server?`,
                  other: part`Update ${{ count }} servers?`,
                },
              )}`,
            ),
            message: m(
              msg`This restarts ${{ product: "T3 Code" }} on ${{ names }}. Running threads may be interrupted.`,
            ),
            confirmTitle: m(msg({ context: "verb, install an update" })`Update`),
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
              ? m(msg("The update was interrupted."))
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
  const summary = text?.summary ?? null;
  return (
    <GroupedSection {...(summary === null ? {} : { footer: summary })}>
      <ActionRow
        icon="arrow.up.circle"
        title={m(msg("Update all servers"))}
        busyTitle={updating ? m(msg("Updating servers…")) : m(msg("Checking for updates…"))}
        busy={checking || updating}
        spinner
        disabled={!props.connected && problem === null}
        problem={problem ?? undefined}
        onPress={() => {
          if (text === null || problem === null) void run();
          else
            void showReason(problem, text.details, props.connected ? () => void run() : undefined);
        }}
      />
    </GroupedSection>
  );
}
