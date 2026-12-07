import type {
  LanGroupCommand,
  LanGroupId,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupPersonalAiGroupSettings,
  LanGroupPersonalAiSettings,
  LanGroupSnapshot,
  ProjectId,
} from "@t3tools/contracts";
import {
  BellIcon,
  BotIcon,
  CheckIcon,
  CopyIcon,
  LinkIcon,
  LogOutIcon,
  UserRoundCogIcon,
  UsersIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState, type ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { SettingsGroup } from "../../components/settings/SettingsGroup";
import { WorkspacePageContainer } from "../../components/WorkspacePageContainer";
import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  AiModelChoice,
  EffectiveNote,
  modelSelectionLabel,
  useLocalAiModels,
} from "../ai/AiModelChoice";
import {
  createSettingsSaver,
  effectiveAiModel,
  effectiveAiProject,
  groupAiSettings,
  withGroupAiSettings,
} from "../ai/personalAi.logic";
import { getLanGroupClient, sendLanGroupCommand, usePersonalAiState } from "../client/hooks";
import { toastLanGroupFailure } from "./feedback";
import { useGroupAis } from "./LanGroupMembersPanel";
import type { LanGroupSurface } from "./LanGroupView";
import { MemberMark, PresenceLabel } from "./memberBits";
import { useMentionsOnly } from "./mentionsOnly";
import { memberAiName, memberName } from "./names";

const sameMembers = (a: ReadonlyArray<LanGroupMemberId>, b: ReadonlyArray<LanGroupMemberId>) =>
  a.length === b.length && a.every((id) => b.includes(id));

function Section({
  title,
  icon,
  children,
}: {
  readonly title: string;
  readonly icon: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5">
      <h2 className="flex items-center gap-2 px-4 text-base font-semibold [&_svg]:size-4 [&_svg]:text-muted-foreground">
        {icon}
        {title}
      </h2>
      <SettingsGroup>{children}</SettingsGroup>
    </section>
  );
}

function Row({
  title,
  description,
  control,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly control?: ReactNode;
}) {
  return (
    <div
      data-slot="settings-row"
      className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-8"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <h3 className="text-sm font-medium">{title}</h3>
        {description ? (
          <p className="max-w-2xl text-xs leading-normal text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {control ? <div className="flex min-w-0 shrink-0 items-center gap-2">{control}</div> : null}
    </div>
  );
}

/**
 * A member list on the group. Ticks show at once and reach the host one at a time, in the order
 * ticked, each building on the one before, so the host ends on the last list.
 */
function useMemberListUpdate(
  groupId: LanGroupId,
  confirmed: ReadonlyArray<LanGroupMemberId>,
  command: (
    next: ReadonlyArray<LanGroupMemberId>,
  ) => Extract<LanGroupCommand, { type: "group.update" }>,
) {
  const gt = useGT();
  const [pending, setPending] = useState<ReadonlyArray<LanGroupMemberId> | null>(null);
  const sendQueue = useRef<Promise<unknown>>(Promise.resolve());
  if (pending !== null && sameMembers(pending, confirmed)) setPending(null);
  const current = pending ?? confirmed;
  const toggle = (memberId: LanGroupMemberId, checked: boolean) => {
    const next = checked
      ? [...current.filter((id) => id !== memberId), memberId]
      : current.filter((id) => id !== memberId);
    setPending(next);
    sendQueue.current = sendQueue.current.then(() =>
      sendLanGroupCommand(groupId, command(next)).catch((error: unknown) => {
        setPending(null);
        toastLanGroupFailure(gt("Could not change the group settings"), error);
      }),
    );
  };
  return [current, toggle] as const;
}

/** Members other than `except` who joined from T3 Code, so they can have an AI that hands out work. */
function desktopMembers(snapshot: LanGroupSnapshot, except: LanGroupMemberId) {
  return snapshot.members.filter(
    // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- how the member joined, not an RPC client
    (member) => member.id !== except && member.client === "desktop",
  );
}

function MemberChecks({
  members,
  checked,
  label,
  empty,
  onToggle,
}: {
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly checked: ReadonlyArray<LanGroupMemberId>;
  readonly label: (member: LanGroupMember) => string;
  readonly empty: ReactNode;
  readonly onToggle: (memberId: LanGroupMemberId, checked: boolean) => void;
}) {
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-2 px-4 pb-3">
      {members.length === 0 ? (
        <p className="text-xs text-muted-foreground">{empty}</p>
      ) : (
        members.map((member) => (
          <label key={member.id} className="flex cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              checked={checked.includes(member.id)}
              onCheckedChange={(next) => onToggle(member.id, next)}
            />
            {label(member)}
          </label>
        ))
      )}
    </div>
  );
}

function useGroupUpdate(groupId: LanGroupId) {
  const gt = useGT();
  return (command: Extract<LanGroupCommand, { type: "group.update" }>) =>
    sendLanGroupCommand(groupId, command).catch((error: unknown) =>
      toastLanGroupFailure(gt("Could not change the group settings"), error),
    );
}

function InviteRows({ groupId, snapshot }: { groupId: LanGroupId; snapshot: LanGroupSnapshot }) {
  const gt = useGT();
  const isOwner = snapshot.me === snapshot.group.ownerMemberId;
  // invite.renew answers with the new link; the snapshot only has it on the next resubscribe.
  const [renewedUrl, setRenewedUrl] = useState<string | null>(null);
  const [renewing, setRenewing] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const inviteUrl = renewedUrl ?? snapshot.inviteUrl;

  if (inviteUrl === null) {
    return (
      <Row
        title={gt("Invite link")}
        description={gt(
          "Only the group owner can share the invite link. Ask them to send it to whoever should join.",
        )}
      />
    );
  }
  const renew = async () => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Make a new invite link? The current link stops working for anyone who has not joined yet.",
      ),
    );
    if (confirmed === false) return;
    setRenewing(true);
    const result = await sendLanGroupCommand(groupId, { type: "invite.renew" }).catch(
      (error: unknown) => {
        toastLanGroupFailure(gt("Could not make a new invite link"), error);
        return null;
      },
    );
    setRenewing(false);
    if (result?.inviteUrl) setRenewedUrl(result.inviteUrl);
  };
  return (
    <>
      <Row
        title={gt("Invite link")}
        description={gt(
          "People on the same network open it in a browser, or paste it into T3 Code to join. It works for 24 hours.",
        )}
        control={
          isOwner ? (
            <Button size="sm" variant="outline" disabled={renewing} onClick={() => void renew()}>
              <T context="button, replaces the group's invite link">New link</T>
            </Button>
          ) : null
        }
      />
      <div className="flex items-center gap-2 px-4 py-3">
        <Input
          aria-label={gt("Invite link")}
          className="min-w-0 flex-1"
          readOnly
          value={inviteUrl}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button size="sm" variant="outline" onClick={() => copyToClipboard(inviteUrl, undefined)}>
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          {isCopied ? gt("Copied") : gt("Copy invite link")}
        </Button>
      </div>
    </>
  );
}

function MemberRows({ groupId, snapshot }: { groupId: LanGroupId; snapshot: LanGroupSnapshot }) {
  const gt = useGT();
  const isOwner = snapshot.me === snapshot.group.ownerMemberId;
  const ais = useGroupAis(snapshot);
  const remove = async (member: LanGroupMember) => {
    const confirmed = await requestConfirmDialog(
      gt("Remove {name} from the group? They lose access right away.", { name: member.name }),
      { variant: "destructive" },
    );
    if (confirmed === false) return;
    await sendLanGroupCommand(groupId, { type: "member.remove", memberId: member.id }).catch(
      (error: unknown) =>
        toastLanGroupFailure(gt("Could not remove {name}", { name: member.name }), error),
    );
  };
  return (
    <>
      {snapshot.members.map((member) => (
        <div key={member.id} className="flex min-h-12 items-center gap-2.5 px-4 py-2 text-sm">
          <MemberMark name={member.name} />
          <span className="min-w-0 truncate font-medium">{member.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {member.id === snapshot.group.ownerMemberId
              ? gt("Owner", { $context: "the person who hosts a LAN group" })
              : // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- how the member joined, not an RPC client
                member.client === "browser"
                ? gt("Member, in a browser")
                : gt("Member", { $context: "someone in a LAN group" })}
          </span>
          <span className="ms-auto">
            <PresenceLabel presence={member.online ? "online" : "offline"} />
          </span>
          {isOwner && member.id !== snapshot.group.ownerMemberId ? (
            <Button
              size="xs"
              variant="ghost-destructive"
              aria-label={gt("Remove {name}", { name: member.name })}
              onClick={() => void remove(member)}
            >
              <T context="button, removes a person from a LAN group">Remove</T>
            </Button>
          ) : null}
        </div>
      ))}
      {ais.map((ai) => (
        <div key={ai.key} className="flex min-h-12 items-center gap-2.5 px-4 py-2 text-sm">
          <MemberMark name={ai.name} ai />
          <span className="min-w-0 truncate font-medium">{ai.name}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{ai.host}</span>
          <span className="ms-auto">
            <PresenceLabel presence={ai.presence} />
          </span>
        </div>
      ))}
    </>
  );
}

/** The group AI's project, picked from this computer's projects; only the owner's app has them. */
function ProjectPicker({ groupId, label }: { groupId: LanGroupId; label: string | null }) {
  const gt = useGT();
  const update = useGroupUpdate(groupId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === primaryEnvironmentId &&
      project.isScratch !== true &&
      (project.archivedAt ?? null) === null,
  );
  const current = projects.find((project) => project.title === label)?.id ?? null;
  const titles = new Map(projects.map((project) => [project.id as string, project.title]));
  return (
    <Select
      value={current}
      onValueChange={(value) =>
        void update({ type: "group.update", groupAiProjectId: (value as ProjectId | null) ?? null })
      }
    >
      <SelectTrigger size="sm" className="min-w-48" aria-label={gt("Group AI project")}>
        <SelectValue>
          {(value: string | null) =>
            value === null ? (label ?? gt("Choose a project")) : (titles.get(value) ?? value)
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {projects.map((project) => (
          <SelectItem key={project.id} value={project.id}>
            {project.title}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function GroupAiRows({
  groupId,
  snapshot,
  surface,
}: {
  groupId: LanGroupId;
  snapshot: LanGroupSnapshot;
  surface: LanGroupSurface;
}) {
  const gt = useGT();
  const isOwner = snapshot.me === snapshot.group.ownerMemberId;
  const ownerName = memberName(snapshot.members, snapshot.group.ownerMemberId);
  const { projectLabel } = snapshot.group.groupAi;
  const [directCommanders, toggle] = useMemberListUpdate(
    groupId,
    snapshot.group.groupAi.directCommanders,
    (next) => ({ type: "group.update", directCommanders: next }),
  );
  const others = snapshot.members.filter((member) => member.id !== snapshot.group.ownerMemberId);
  const commanders = [
    ownerName,
    ...others.filter((member) => directCommanders.includes(member.id)).map((member) => member.name),
  ];
  return (
    <>
      <Row
        title={gt("Project")}
        description={gt(
          "The group AI works in this project on {name}'s computer, with {name}'s account.",
          {
            name: ownerName,
          },
        )}
        control={
          isOwner && surface === "app" ? (
            <ProjectPicker groupId={groupId} label={projectLabel} />
          ) : (
            <span className="text-sm">{projectLabel ?? gt("Not chosen yet")}</span>
          )
        }
      />
      <Row
        title={gt("Who can command the group AI directly")}
        description={
          isOwner
            ? gt("You always can. Requests from anyone unchecked wait for your approval.")
            : gt("Requests from anyone else wait for the group owner's approval.")
        }
        control={isOwner ? null : <span className="text-sm">{commanders.join(", ")}</span>}
      />
      {isOwner ? (
        <MemberChecks
          members={others}
          checked={directCommanders}
          label={(member) => member.name}
          empty={<T>No one else has joined yet.</T>}
          onToggle={toggle}
        />
      ) : null}
      {isOwner && surface === "app" ? (
        <GroupAiWorkRows groupId={groupId} snapshot={snapshot} />
      ) : null}
    </>
  );
}

/** The owner's choices for the group AI: its model, and whose AI may hand it work. */
function GroupAiWorkRows({
  groupId,
  snapshot,
}: {
  groupId: LanGroupId;
  snapshot: LanGroupSnapshot;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const update = useGroupUpdate(groupId);
  const { groupAi } = snapshot.group;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // Found by name, as ProjectPicker does: the group only carries the project's name.
  const projectId =
    useProjects().find(
      (project) =>
        project.environmentId === primaryEnvironmentId && project.title === groupAi.projectLabel,
    )?.id ?? null;
  const { entries, projectDefault } = useLocalAiModels(projectId);
  const model = groupAi.modelSelection ?? null;
  const [trusted, toggleTrusted] = useMemberListUpdate(
    groupId,
    groupAi.trustedDispatchers ?? [],
    (next) => ({ type: "group.update", groupAiTrustedDispatchers: next }),
  );
  return (
    <>
      <Row
        title={gt("Model", { $context: "the model and reasoning effort the group AI uses" })}
        description={
          model === null && projectDefault !== null ? (
            <EffectiveNote
              value={modelSelectionLabel(entries, projectDefault, resolve)}
              source="project"
            />
          ) : (
            gt("The model and reasoning effort the group AI works with, from your computer.")
          )
        }
        control={
          <AiModelChoice
            projectId={projectId}
            value={model}
            defaultLabel={gt("Project default", { $context: "model choice" })}
            ariaLabel={gt("Group AI model")}
            resetLabel={gt("Use the project's default model")}
            onChange={(next) => void update({ type: "group.update", groupAiModel: next })}
          />
        }
      />
      <Row
        title={gt("Whose AI can hand the group AI work")}
        description={gt(
          "Tasks from these members' AIs start right away. Tasks from other AIs wait for your approval.",
        )}
      />
      <MemberChecks
        members={desktopMembers(snapshot, snapshot.group.ownerMemberId)}
        checked={trusted}
        label={(member) => memberAiName(member.name, resolve)}
        empty={<T>No one with an AI has joined yet.</T>}
        onToggle={toggleTrusted}
      />
      <Row
        title={gt("The person who asked can approve for you")}
        description={gt(
          "When the group AI needs a command approved or a question answered, the person whose task it is can reply too.",
        )}
        control={
          <Switch
            aria-label={gt("The person who asked can approve the group AI's requests")}
            checked={groupAi.requesterMayApprove ?? true}
            onCheckedChange={(checked) =>
              void update({ type: "group.update", groupAiRequesterMayApprove: checked })
            }
          />
        }
      />
    </>
  );
}

const DEFAULT_CHOICE = "default";

/** 我的 AI 在这个群: what my AI uses here, each value this group's own or my default. */
function MyAiRows({
  groupId,
  snapshot,
  settings,
}: {
  groupId: LanGroupId;
  snapshot: LanGroupSnapshot;
  settings: LanGroupPersonalAiSettings;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [saver] = useState(() =>
    createSettingsSaver((next: LanGroupPersonalAiSettings) =>
      getLanGroupClient().updatePersonalAi(next),
    ),
  );
  const save = (
    change: (
      current: LanGroupPersonalAiGroupSettings,
    ) => Partial<Omit<LanGroupPersonalAiGroupSettings, "groupId">>,
  ) =>
    void saver(
      settings,
      (current) => withGroupAiSettings(current, groupId, change(groupAiSettings(current, groupId))),
      (error) => toastLanGroupFailure(gt("Could not save your AI's settings"), error),
    );
  const group = groupAiSettings(settings, groupId);
  const project = effectiveAiProject(settings, groupId);
  const model = effectiveAiModel(settings, groupId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects().filter(
    (candidate) =>
      candidate.environmentId === primaryEnvironmentId &&
      candidate.isScratch !== true &&
      ((candidate.archivedAt ?? null) === null || candidate.id === group.projectId),
  );
  const titles = new Map(projects.map((candidate) => [candidate.id as string, candidate.title]));
  const { entries, projectDefault } = useLocalAiModels(project.projectId);
  const shownModel = model.selection ?? projectDefault;
  const useDefault = gt("Use default", { $context: "follow my AI's default setting" });
  return (
    <>
      <Row
        title={gt("Project", { $context: "the project my AI works in" })}
        description={
          project.projectId === null || project.source === null ? (
            gt("No project yet. Tasks for your AI wait until one is set.")
          ) : (
            <EffectiveNote
              value={titles.get(project.projectId) ?? gt("A project not on this computer")}
              source={project.source}
            />
          )
        }
        control={
          <Select
            value={group.projectId ?? DEFAULT_CHOICE}
            onValueChange={(value) =>
              save(() => ({
                projectId: value === null || value === DEFAULT_CHOICE ? null : (value as ProjectId),
              }))
            }
          >
            <SelectTrigger
              size="sm"
              className="min-w-48"
              aria-label={gt("Project for my AI in this group")}
            >
              <SelectValue>
                {(value: string | null) =>
                  value === null || value === DEFAULT_CHOICE
                    ? useDefault
                    : (titles.get(value) ?? gt("A project not on this computer"))
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={DEFAULT_CHOICE}>{useDefault}</SelectItem>
              {projects.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {candidate.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <Row
        title={gt("Model", { $context: "the model and reasoning effort my AI uses" })}
        description={
          shownModel === null ? undefined : (
            <EffectiveNote
              value={modelSelectionLabel(entries, shownModel, resolve)}
              source={model.source}
            />
          )
        }
        control={
          <AiModelChoice
            projectId={project.projectId}
            value={group.modelSelection}
            defaultLabel={useDefault}
            ariaLabel={gt("Model for my AI in this group")}
            resetLabel={gt("Use my AI's default model")}
            onChange={(next) => save(() => ({ modelSelection: next }))}
          />
        }
      />
      <Row
        title={gt("The person who asked can approve for me")}
        description={gt(
          "When my AI needs a command approved or a question answered for someone's task, that person can reply too.",
        )}
        control={
          <Switch
            aria-label={gt("The person who asked can approve my AI's requests")}
            checked={group.requesterMayApprove}
            onCheckedChange={(checked) => save(() => ({ requesterMayApprove: checked }))}
          />
        }
      />
      <Row
        title={gt("Whose AI can hand my AI work")}
        description={gt(
          "Tasks from these members' AIs start right away. Tasks from other AIs wait for my yes or no.",
        )}
      />
      <MemberChecks
        members={desktopMembers(snapshot, snapshot.me)}
        checked={group.trustedDispatchers}
        label={(member) => memberAiName(member.name, resolve)}
        empty={<T>No one with an AI has joined yet.</T>}
        onToggle={(memberId, checked) =>
          save((current) => ({
            trustedDispatchers: checked
              ? [...current.trustedDispatchers.filter((id) => id !== memberId), memberId]
              : current.trustedDispatchers.filter((id) => id !== memberId),
          }))
        }
      />
    </>
  );
}

/** Only in this computer's app, while my AI is offered to groups. */
function MyAiSection({ groupId, snapshot }: { groupId: LanGroupId; snapshot: LanGroupSnapshot }) {
  const gt = useGT();
  const state = usePersonalAiState();
  if (state === null || !state.settings.enabled) return null;
  return (
    <Section title={gt("My AI in this group")} icon={<UserRoundCogIcon />}>
      <MyAiRows groupId={groupId} snapshot={snapshot} settings={state.settings} />
    </Section>
  );
}

function AlertRow({ groupId }: { groupId: LanGroupId }) {
  const gt = useGT();
  const [mentionsOnly, setMentionsOnly] = useMentionsOnly(groupId);
  return (
    <Row
      title={gt("Only alert me when I'm @-mentioned")}
      description={gt(
        "Other new messages from this group still count as unread. Saved on this computer.",
      )}
      control={
        <Switch
          aria-label={gt("Only alert me when I'm @-mentioned")}
          checked={mentionsOnly}
          onCheckedChange={setMentionsOnly}
        />
      }
    />
  );
}

/** 设置与邀请: the invite link, who is in the group, and how the group AI works. */
export function LanGroupSettingsTab({
  groupId,
  snapshot,
  surface,
  onLeave,
}: {
  readonly groupId: LanGroupId;
  readonly snapshot: LanGroupSnapshot;
  readonly surface: LanGroupSurface;
  readonly onLeave?: () => void;
}) {
  const gt = useGT();
  const isOwner = snapshot.me === snapshot.group.ownerMemberId;
  const memberCount = snapshot.members.length;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
      <WorkspacePageContainer className="gap-8">
        <Section title={gt("Invite people")} icon={<LinkIcon />}>
          <InviteRows groupId={groupId} snapshot={snapshot} />
        </Section>
        <Section
          title={gt("{count, plural, =1 {Members · 1 person} other {Members · {count} people}}", {
            count: memberCount,
          })}
          icon={<UsersIcon />}
        >
          <MemberRows groupId={groupId} snapshot={snapshot} />
        </Section>
        <Section title={gt("Group AI")} icon={<BotIcon />}>
          <GroupAiRows groupId={groupId} snapshot={snapshot} surface={surface} />
        </Section>
        {surface === "app" ? <MyAiSection groupId={groupId} snapshot={snapshot} /> : null}
        <Section
          title={gt("Alerts", { $context: "settings for new message alerts" })}
          icon={<BellIcon />}
        >
          <AlertRow groupId={groupId} />
        </Section>
        {!isOwner && surface === "app" && onLeave ? (
          <div>
            <Button
              variant="destructive-outline"
              onClick={async () => {
                const confirmed = await requestConfirmDialog(
                  gt("Leave {group}? You need a new invite link to come back.", {
                    group: snapshot.group.name,
                  }),
                  { variant: "destructive" },
                );
                if (confirmed !== false) onLeave();
              }}
            >
              <LogOutIcon />
              <T>Leave group</T>
            </Button>
          </div>
        ) : null}
      </WorkspacePageContainer>
    </div>
  );
}
