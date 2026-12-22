import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  planProjectActionsSync,
  projectActionsSyncTransform,
  takenProjectScriptIds,
  writeProjectScripts,
} from "@t3tools/client-runtime/state/project-actions";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-i18n";
import { Atom } from "effect/reactivity";
import { useMemo, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  sessionHasScope,
} from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ConfirmRow, Note } from "./controls.tsx";

export function ProjectActionsSyncSection(props: {
  readonly members: ReadonlyArray<EnvironmentProject>;
}) {
  const m = useMessages();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  // `members` is a new array each render, so the atom is keyed by the environments in it.
  const environmentKey = JSON.stringify(props.members.map((member) => member.environmentId));
  const writableAtom = useMemo(
    () =>
      Atom.make(
        (get) =>
          new Set(
            (JSON.parse(environmentKey) as EnvironmentId[]).filter((environmentId) =>
              sessionHasScope(
                get(environmentSession.sessionStateAtom(environmentId)),
                AuthSettingsWriteScope,
              ),
            ),
          ),
      ),
    [environmentKey],
  );
  const writable = useAtomValue(writableAtom);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; failed: boolean } | null>(null);
  const checkouts = props.members.map((project) => {
    const presentation = presentations.get(project.environmentId);
    return {
      key: `${project.environmentId}:${project.id}`,
      label: `${presentation?.entry.target.label ?? m(msg("Environment"))} · ${project.workspaceRoot}`,
      project,
      config:
        presentation?.connection.phase === "connected" ? (presentation.serverConfig ?? null) : null,
      writable: writable.has(project.environmentId),
    };
  });

  const sync = async (sourceKey: string) => {
    if (saving) return;
    const { scripts, targets } = planProjectActionsSync(checkouts, sourceKey);
    if (
      targets.some((target) => !readEnvironmentScope(target.environmentId, AuthSettingsWriteScope))
    ) {
      setStatus({
        text: mNow(msg("This connection cannot change environment settings.")),
        failed: true,
      });
      return;
    }
    setSaving(true);
    setStatus(null);
    const takenIds = takenProjectScriptIds(
      projects,
      [...presentations.values()].flatMap((entry) => entry.serverConfig ?? []),
    );
    const { result, savedTargets } = await writeProjectScripts<unknown>({
      targets,
      projects,
      transform: projectActionsSyncTransform(scripts, takenIds),
      commands: {
        updateSettings: (request) =>
          runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, request),
        upsertKeybinding: (request) =>
          runAtomCommand(appAtomRegistry, serverEnvironment.upsertKeybinding, request),
        removeKeybinding: (request) =>
          runAtomCommand(appAtomRegistry, serverEnvironment.removeKeybinding, request),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      const count = scripts.length;
      const checkoutCount = targets.length;
      setStatus({
        text: mNow(
          msg`Copied ${plural({ count }, { one: part`${{ count }} action`, other: part`${{ count }} actions` })} to ${plural({ checkouts: checkoutCount }, { one: part`${{ checkouts: checkoutCount }} checkout`, other: part`${{ checkouts: checkoutCount }} checkouts` })}.`,
        ),
        failed: false,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setStatus({
      text: [
        ...(savedTargets.length > 0
          ? [
              mNow(
                msg`Actions were already saved to ${{ checkouts: savedTargets.join(", ") }}. Retry to finish.`,
              ),
            ]
          : []),
        error instanceof Error
          ? (errorDisplayMessage(error, mNow) ?? error.message)
          : mNow(msg("An error occurred.")),
      ].join(" "),
      failed: true,
    });
  };

  const sources = checkouts.filter((checkout) => checkout.config !== null);
  return (
    <>
      <GroupedSection
        title={m(msg("Sync actions"))}
        footer={m(
          msg(
            "Copy actions once to this project's checkouts on other connected environments. Their action lists will be replaced. Shortcuts aren't copied.",
          ),
        )}
      >
        {sources.map((checkout) => {
          const plan = planProjectActionsSync(checkouts, checkout.key);
          const count = plan.scripts.length;
          const actions =
            count === 0
              ? m(msg("This checkout has no actions. Syncing will clear the destination lists."))
              : m(
                  msg`${plural({ count }, { one: part`${{ count }} action`, other: part`${{ count }} actions` })}: ${{ names: plan.scripts.map((script) => script.name).join(", ") }}`,
                );
          const lines = plan.destinations.map(({ checkout: destination, status: state }) =>
            state === "offline"
              ? m(msg`${{ checkout: destination.label }} (offline, skipped)`)
              : state === "readOnly"
                ? m(msg`${{ checkout: destination.label }} (no permission to edit actions)`)
                : destination.label,
          );
          return (
            <ConfirmRow
              key={checkout.key}
              icon="arrow.triangle.2.circlepath"
              title={[
                m(msg("Copy from")),
                checkout.label,
                actions,
                // A blocked row cannot arm, so it names the reason here.
                ...(plan.canSync ? [] : lines),
              ].join("\n")}
              confirmTitle={[m(msg("Sync actions")), m(msg("Copy to")), ...lines].join("\n")}
              destructive
              disabled={saving || !plan.canSync}
              onConfirm={() => void sync(checkout.key)}
            />
          );
        })}
      </GroupedSection>
      {sources.some(
        (checkout) => planProjectActionsSync(checkouts, checkout.key).targets.length > 0,
      ) ? null : (
        <Note>{m(msg("Connect another environment with this project to sync its actions."))}</Note>
      )}
      {status === null ? null : status.failed ? (
        <Note tone="danger">{status.text}</Note>
      ) : (
        <Note>{status.text}</Note>
      )}
    </>
  );
}
