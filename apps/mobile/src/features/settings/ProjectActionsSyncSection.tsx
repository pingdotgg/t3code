import {
  planProjectActionsSync,
  projectActionsSyncTransform,
  takenProjectScriptIds,
  writeProjectScripts,
} from "@t3tools/client-runtime/state/project-actions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";

export function ProjectActionsSyncSection(props: {
  readonly members: readonly EnvironmentProject[];
  readonly connectedTargets: readonly SettingsTarget[];
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(props.members, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "project actions update",
    reportFailure: false,
  });
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    label: "action shortcut update",
    reportFailure: false,
  });
  const removeKeybinding = useAtomCommand(serverEnvironment.removeKeybinding, {
    label: "action shortcut removal",
    reportFailure: false,
  });
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const checkouts = props.members.map((project) => ({
    key: `${project.environmentId}:${project.id}`,
    label: `${environments.find((entry) => entry.environmentId === project.environmentId)?.label ?? gt`Environment`} · ${project.workspaceRoot}`,
    project,
    config:
      props.connectedTargets.find((entry) => entry.environmentId === project.environmentId)
        ?.serverConfig ?? null,
    writable: writable.has(project.environmentId),
  }));

  const sync = async (sourceKey: string) => {
    if (savingRef.current) return;
    // The confirmation can stay open while settings change, so read them again.
    const latest = checkouts.map((checkout) => ({
      ...checkout,
      config:
        checkout.config &&
        (appAtomRegistry.get(serverEnvironment.configValueAtom(checkout.project.environmentId)) ??
          checkout.config),
    }));
    const { scripts, targets } = planProjectActionsSync(latest, sourceKey);
    if (
      targets.some((target) => !readEnvironmentScope(target.environmentId, AuthSettingsWriteScope))
    ) {
      Dialog.alert(
        gt`Failed to save project actions`,
        gt`This connection cannot change environment settings.`,
      );
      return;
    }
    savingRef.current = true;
    setSaving(true);
    const takenIds = takenProjectScriptIds(
      projects,
      environments.flatMap(
        ({ environmentId }) =>
          appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) ?? [],
      ),
    );
    const { result, savedTargets } = await writeProjectScripts<unknown>({
      targets,
      projects,
      transform: projectActionsSyncTransform(scripts, takenIds),
      commands: { updateSettings, upsertKeybinding, removeKeybinding },
    });
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Success") {
      const count = scripts.length;
      const checkoutCount = targets.length;
      Dialog.alert(
        gt`Actions synced`,
        gt`Copied ${plural({ count }, { one: part`${{ count }} action`, other: part`${{ count }} actions` })} to ${plural({ checkouts: checkoutCount }, { one: part`${{ checkouts: checkoutCount }} checkout`, other: part`${{ checkouts: checkoutCount }} checkouts` })}.`,
      );
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Failed to save project actions`,
      [
        ...(savedTargets.length > 0
          ? [
              gt`Actions were already saved to ${{ checkouts: savedTargets.join(", ") }}. Retry to finish.`,
            ]
          : []),
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : gt`An error occurred.`,
      ].join(" "),
    );
  };

  const describe = (sourceKey: string) => {
    const plan = planProjectActionsSync(checkouts, sourceKey);
    const count = plan.scripts.length;
    return {
      ...plan,
      actions:
        count === 0
          ? gt`This checkout has no actions. Syncing will clear the destination lists.`
          : gt`${plural({ count }, { one: part`${{ count }} action`, other: part`${{ count }} actions` })}: ${{ names: plan.scripts.map((script) => script.name).join(", ") }}`,
    };
  };

  const confirm = (sourceKey: string) => {
    const { actions, destinations, canSync } = describe(sourceKey);
    const lines = destinations.map(({ checkout, status }) =>
      status === "offline"
        ? gt`${{ checkout: checkout.label }} (offline, skipped)`
        : status === "readOnly"
          ? gt`${{ checkout: checkout.label }} (no permission to edit actions)`
          : checkout.label,
    );
    const message = [actions, [gt`Copy to`, ...lines].join("\n")].join("\n\n");
    if (!canSync) {
      Dialog.alert(gt`Sync actions`, message);
      return;
    }
    void Dialog.confirm({
      title: gt`Sync actions`,
      message,
      confirmText: gt`Sync actions`,
      destructive: true,
      onConfirm: () => void sync(sourceKey),
    });
  };

  const sources = checkouts.filter((checkout) => checkout.config !== null);
  return (
    <SettingsSection
      title={gt`Sync actions`}
      footer={gt`Copy actions once to this project's checkouts on other connected environments. Their action lists will be replaced. Shortcuts aren't copied.`}
    >
      {sources.map((checkout) => (
        <SettingsActionRow
          key={checkout.key}
          icon="arrow.triangle.2.circlepath"
          label={checkout.label}
          description={describe(checkout.key).actions}
          disabled={saving}
          loading={saving}
          onPress={() => confirm(checkout.key)}
        />
      ))}
    </SettingsSection>
  );
}
