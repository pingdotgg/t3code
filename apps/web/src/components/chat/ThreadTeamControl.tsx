import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  isListedThreadLineage,
  THREAD_TEAM_MAX_MEMBERS,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
  type ThreadTeam,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, UsersIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import {
  getDefaultProviderInstanceModel,
  isProviderInstancePickerReady,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import { useThreadShell } from "~/state/entities";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { canUseThreadTeamAtom, draftTeamAtom } from "~/state/threadTeam";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { CrossReviewerPicker, crossReviewerLabel } from "./CrossReviewReviewer";

const NO_TEAM: ThreadTeam = [];

/**
 * The team of the composer's thread. A draft keeps it until its first message starts the thread
 * with it; a started thread saves each change on its server. Side chats and delegated work have none.
 */
export function ComposerTeamControl({
  routeKind,
  routeThreadRef,
  ...control
}: {
  readonly routeKind: "server" | "draft";
  readonly routeThreadRef: ScopedThreadRef;
} & Omit<Parameters<typeof ThreadTeamControl>[0], "team" | "onSave">) {
  const gt = useGT();
  const m = useMessages();
  const available = useAtomValue(canUseThreadTeamAtom(routeThreadRef.environmentId));
  const shell = useThreadShell(routeKind === "server" ? routeThreadRef : null);
  const draftAtom = draftTeamAtom(scopedThreadKey(routeThreadRef));
  const draftTeam = useAtomValue(draftAtom);
  const setTeam = useOrchestrationCommand(threadEnvironment.setTeam, { reportFailure: false });
  if (!available) return null;
  if (routeKind === "draft") {
    return (
      <ThreadTeamControl
        {...control}
        team={draftTeam}
        onSave={(team) => {
          appAtomRegistry.set(draftAtom, team);
          return Promise.resolve(true);
        }}
      />
    );
  }
  if (shell === null || !isListedThreadLineage(shell.lineage)) return null;
  return (
    <ThreadTeamControl
      {...control}
      team={shell.team ?? NO_TEAM}
      onSave={async (team) => {
        const result = await setTeam({
          environmentId: routeThreadRef.environmentId,
          input: { threadId: routeThreadRef.threadId, team },
        });
        if (result._tag !== "Failure") return true;
        toastManager.add({
          type: "error",
          title: gt`Could not save the team`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Check the connection and try again.`,
        });
        return false;
      }}
    />
  );
}

/** The composer's team button: how many models the thread's agent leads, and the editor for them. */
function ThreadTeamControl({
  environmentId,
  lead,
  team,
  instanceEntries,
  size,
  disabled,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly lead: ModelSelection;
  readonly team: ThreadTeam;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly size: ComposerControlSize;
  readonly disabled: boolean;
  /** Resolves false when the team could not be saved, which keeps the editor open. */
  readonly onSave: (team: ThreadTeam) => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const label =
    team.length === 0
      ? gt`Team: add models for this thread's agent to lead`
      : gt`Team of ${{ count: team.length + 1 }}`;
  return (
    <>
      <SharedTooltipTrigger
        label={label}
        render={
          <ComposerControl
            size={size}
            aria-label={label}
            aria-pressed={team.length > 0}
            disabled={disabled}
            data-thread-team-control=""
            onClick={() => setOpen(true)}
          >
            <ComposerControlIcon icon={UsersIcon} size={size} />
            {team.length > 0 ? (
              <span data-composer-control-label className="tabular-nums">
                {team.length + 1}
              </span>
            ) : null}
          </ComposerControl>
        }
      />
      {open ? (
        <ThreadTeamDialog
          environmentId={environmentId}
          lead={lead}
          team={team}
          instanceEntries={instanceEntries}
          onSave={onSave}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function ThreadTeamDialog({
  environmentId,
  lead,
  team,
  instanceEntries,
  onSave,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly lead: ModelSelection;
  readonly team: ThreadTeam;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly onSave: (team: ThreadTeam) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const [members, setMembers] = useState<ThreadTeam>(team);
  const [saving, setSaving] = useState(false);
  const ready = instanceEntries.filter(isProviderInstancePickerReady);
  const leadName = crossReviewerLabel(providers, lead, m);

  const taken = (selection: ModelSelection, except?: number) =>
    members.some(
      (member, at) =>
        at !== except &&
        member.instanceId === selection.instanceId &&
        member.model === selection.model,
    );
  const nextMember = (): ModelSelection | null => {
    const used = new Set([lead, ...members].map((member) => member.instanceId));
    for (const entry of [...ready.filter((ready) => !used.has(ready.instanceId)), ...ready]) {
      const preferred = getDefaultProviderInstanceModel(providers, entry.instanceId);
      const model = [preferred, ...entry.models.map((candidate) => candidate.slug)].find(
        (slug) => slug !== undefined && !taken(createModelSelection(entry.instanceId, slug)),
      );
      if (model !== undefined) return createModelSelection(entry.instanceId, model);
    }
    return null;
  };
  const canAdd = members.length < THREAD_TEAM_MAX_MEMBERS && nextMember() !== null;
  const changed = JSON.stringify(members) !== JSON.stringify(team);

  const save = () => {
    if (!changed) {
      onClose();
      return;
    }
    setSaving(true);
    void onSave(members).then((saved) => {
      setSaving(false);
      if (saved) onClose();
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Team`}</DialogTitle>
          <DialogDescription>
            {gt`${{ lead: leadName }} leads this thread. It splits your request into tasks, hands them to the members, and reviews what they send back before it answers you.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <section className="space-y-1">
              <h3 className="font-medium text-sm">
                {gt({ context: "noun: the agent that leads a team" })`Lead`}
              </h3>
              <p className="truncate text-sm">{leadName}</p>
              <p className="text-muted-foreground text-xs">
                <T>Change the lead with the composer's model picker.</T>
              </p>
            </section>
            <section className="space-y-2">
              <h3 className="font-medium text-sm">{gt`Members`}</h3>
              {members.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {ready.length === 0
                    ? gt`No provider is ready. Turn one on in Settings.`
                    : gt`Add the models the lead can hand work to. Each can run on its own account and effort.`}
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {members.map((member, index) => (
                    <li
                      key={`${member.instanceId}:${member.model}`}
                      className="flex items-center justify-between gap-1.5"
                    >
                      <CrossReviewerPicker
                        environmentId={environmentId}
                        selection={member}
                        instanceEntries={ready}
                        providers={providers}
                        settings={settings}
                        disabled={saving}
                        onChange={(next) => {
                          if (taken(next, index)) return;
                          setMembers(members.map((current, at) => (at === index ? next : current)));
                        }}
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Remove member`}
                        disabled={saving}
                        onClick={() => setMembers(members.filter((_, at) => at !== index))}
                      >
                        <XIcon />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {canAdd ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    const next = nextMember();
                    if (next !== null) setMembers([...members, next]);
                  }}
                >
                  <PlusIcon />
                  <T>Add member</T>
                </Button>
              ) : null}
            </section>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={saving} onClick={save}>
            {saving ? <Spinner /> : null}
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
