import type {
  LanGroupAiRequest,
  LanGroupAiRequestStatus,
  LanGroupJobDecision,
  LanGroupPersonalAiSettings,
  LanGroupPersonalAiState,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { BotIcon, GitBranchIcon, UserIcon } from "lucide-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { WorkspacePageContainer } from "../../components/WorkspacePageContainer";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { getLanGroupClient, usePersonalAiState } from "../client/hooks";
import {
  AiModelChoice,
  EffectiveNote,
  modelSelectionLabel,
  useLocalAiModels,
} from "./AiModelChoice";
import {
  createSettingsSaver,
  isAutoAccepted,
  knownGroups,
  splitRequests,
  withAutoAccept,
} from "./personalAi.logic";

/**
 * AI line ④: 设置 → 个人 AI. Job requests waiting for my yes or no, the project my AI works in,
 * and whose requests start without asking.
 */
export function PersonalAiSettingsPage() {
  const state = usePersonalAiState();
  return (
    <div className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto">
      <WorkspacePageContainer width="readable" className="gap-8">
        {state === null ? (
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            <T>Loading your AI's requests…</T>
          </p>
        ) : (
          <PersonalAiSettings state={state} />
        )}
      </WorkspacePageContainer>
    </div>
  );
}

type SettingsChange = (settings: LanGroupPersonalAiSettings) => LanGroupPersonalAiSettings;

function errorDescription(error: unknown) {
  return error instanceof Error ? error.message : undefined;
}

function PersonalAiSettings({ state }: { readonly state: LanGroupPersonalAiState }) {
  const gt = useGT();
  const { pending, recent } = splitRequests(state.requests);
  const [saver] = useState(() =>
    createSettingsSaver((settings: LanGroupPersonalAiSettings) =>
      getLanGroupClient().updatePersonalAi(settings),
    ),
  );
  const save = (change: SettingsChange) =>
    void saver(state.settings, change, (error) =>
      toastManager.add({
        type: "error",
        title: gt("Could not save your AI's settings"),
        description: errorDescription(error),
      }),
    );
  return (
    <>
      <SettingsSection
        title={gt("Requests waiting for you")}
        icon={<BotIcon className="size-4" />}
        variant="plain"
      >
        {pending.length === 0 ? (
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            <T>No requests are waiting. Tasks your group sends to your AI show up here.</T>
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {pending.map((request) => (
              <PendingRequest key={request.job.id} request={request} />
            ))}
          </div>
        )}
      </SettingsSection>
      <SettingsSection title={gt("Rules")}>
        <SettingsRow
          title={gt("Offer my AI to groups")}
          description={gt(
            "Groups I joined can send tasks to my AI on this computer, with my account. Nothing starts unless the rules below allow it or I accept.",
          )}
          control={
            <Switch
              checked={state.settings.enabled}
              onCheckedChange={(checked) => save((settings) => ({ ...settings, enabled: checked }))}
              aria-label={gt("Offer my AI to groups")}
            />
          }
        />
        <ProjectRow settings={state.settings} onChange={save} />
        <ModelRow settings={state.settings} onChange={save} />
        <AutoAcceptRow state={state} onChange={save} />
      </SettingsSection>
      {recent.length === 0 ? null : (
        <SettingsSection title={gt("Recent requests")}>
          {recent.map((request) => (
            <RecentRequest key={request.job.id} request={request} />
          ))}
        </SettingsSection>
      )}
    </>
  );
}

function ProjectRow({
  settings,
  onChange,
}: {
  readonly settings: LanGroupPersonalAiSettings;
  readonly onChange: (change: SettingsChange) => void;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects().filter(
    (project) => project.environmentId === primaryEnvironmentId && project.isScratch !== true,
  );
  const selected = projects.find((project) => project.id === settings.projectId) ?? null;
  return (
    <SettingsRow
      title={gt("Project", { $context: "the project my AI works in" })}
      description={gt(
        "My AI works in this project, each task in a worktree of its own. Accepted requests wait until a project is set.",
      )}
      control={
        <Select
          value={settings.projectId}
          onValueChange={(value) => {
            const next = projects.find((project) => project.id === value);
            if (next !== undefined) onChange((current) => ({ ...current, projectId: next.id }));
          }}
        >
          <SelectTrigger size="sm" aria-label={gt("Project for my AI")}>
            <SelectValue>
              {() =>
                selected?.title ??
                (settings.projectId === null
                  ? gt("Choose a project")
                  : gt("A project not on this computer"))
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
      }
    />
  );
}

function ModelRow({
  settings,
  onChange,
}: {
  readonly settings: LanGroupPersonalAiSettings;
  readonly onChange: (change: SettingsChange) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const value = settings.modelSelection ?? null;
  const { entries, projectDefault } = useLocalAiModels(settings.projectId);
  return (
    <SettingsRow
      title={gt("Model", { $context: "the model and reasoning effort my AI uses" })}
      description={gt(
        "The model and reasoning effort my AI works with. A group can choose its own in the group's settings.",
      )}
      status={
        value === null && projectDefault !== null ? (
          <EffectiveNote
            value={modelSelectionLabel(entries, projectDefault, resolve)}
            source="project"
          />
        ) : undefined
      }
      control={
        <AiModelChoice
          projectId={settings.projectId}
          value={value}
          defaultLabel={gt("Project default", { $context: "model choice" })}
          ariaLabel={gt("Model for my AI")}
          resetLabel={gt("Use the project's default model")}
          onChange={(next) => onChange((current) => ({ ...current, modelSelection: next }))}
        />
      }
    />
  );
}

function AutoAcceptRow({
  state,
  onChange,
}: {
  readonly state: LanGroupPersonalAiState;
  readonly onChange: (change: SettingsChange) => void;
}) {
  const gt = useGT();
  const groups = knownGroups(state.knownMembers, state.settings);
  return (
    <SettingsRow
      title={gt("Start without asking me")}
      description={gt(
        "Tasks from these people start right away. Everyone else's wait for my yes or no.",
      )}
    >
      {groups.length === 0 ? (
        <p className="pb-2.5 text-xs text-muted-foreground">
          <T>People appear here once they send your AI a task.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-3 pt-2 pb-3">
          {groups.map((group) => (
            <div key={group.groupId} className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">{group.groupName}</span>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {group.members.map((entry) => (
                  <label
                    key={entry.memberId}
                    className="flex cursor-pointer items-center gap-2 text-sm text-foreground"
                  >
                    <Checkbox
                      checked={isAutoAccepted(state.settings, entry)}
                      onCheckedChange={(checked) =>
                        onChange((settings) => withAutoAccept(settings, entry, checked))
                      }
                    />
                    {entry.name}
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </SettingsRow>
  );
}

function RequestHeading({ request }: { readonly request: LanGroupAiRequest }) {
  const { job } = request;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40 text-xs text-muted-foreground">
        <UserIcon className="size-3.5" aria-hidden />
      </span>
      <span className="font-medium text-foreground">{job.requestedBy.name}</span>
      <span className="text-muted-foreground">
        {job.ai.type === "group-ai" ? (
          <T>
            asked the group AI in <Var>{job.groupName}</Var>
          </T>
        ) : (
          <T>
            asked your AI in <Var>{job.groupName}</Var>
          </T>
        )}
      </span>
    </div>
  );
}

function PendingRequest({ request }: { readonly request: LanGroupAiRequest }) {
  const gt = useGT();
  const { job } = request;
  const [sending, setSending] = useState<LanGroupJobDecision | null>(null);
  const decide = async (decision: LanGroupJobDecision) => {
    setSending(decision);
    try {
      await getLanGroupClient().decidePersonalAi({ jobId: job.id, decision });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not answer the request"),
        description: errorDescription(error),
      });
    } finally {
      setSending(null);
    }
  };
  return (
    <article className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-4">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <RequestHeading request={request} />
        <Badge variant="warning">{gt("Waiting for you")}</Badge>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="text-base font-semibold text-foreground">{job.task.title}</h3>
        {job.task.requirement === null ? null : (
          <p className="text-xs text-muted-foreground">
            <T>
              Part of <Var>{job.task.requirement}</Var>
            </T>
          </p>
        )}
      </div>
      {job.task.details.trim() === "" ? null : (
        <p className="text-sm whitespace-pre-wrap text-foreground">{job.task.details}</p>
      )}
      {job.task.acceptanceCriteria.length === 0 ? null : (
        <ul className="list-disc pl-5 text-sm text-muted-foreground">
          {job.task.acceptanceCriteria.map((criterion) => (
            <li key={criterion}>{criterion}</li>
          ))}
        </ul>
      )}
      {job.returnReason === null ? null : (
        <p className="rounded-md bg-warning/8 px-2.5 py-1.5 text-xs text-warning-foreground">
          <T>
            Sent back for round <Var>{job.round + 1}</Var>: <Var>{job.returnReason}</Var>
          </T>
        </p>
      )}
      {job.baseBranch === null ? null : (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <GitBranchIcon className="size-3.5" aria-hidden />
          <T>
            Starts from <Var>{job.baseBranch}</Var>
          </T>
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-muted-foreground">
          {gt("{name}'s requests need your yes or no.", { name: job.requestedBy.name })}
        </span>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={sending !== null}
            onClick={() => void decide("decline")}
          >
            <T>Decline</T>
          </Button>
          <Button size="sm" disabled={sending !== null} onClick={() => void decide("accept")}>
            <T>Accept</T>
          </Button>
        </div>
      </div>
    </article>
  );
}

const STATUS_BADGE: Record<
  LanGroupAiRequestStatus,
  "secondary" | "info" | "warning" | "success" | "error"
> = {
  pending: "secondary",
  declined: "secondary",
  running: "info",
  "awaiting-review": "warning",
  done: "success",
  failed: "error",
  withdrawn: "secondary",
};

function RecentRequest({ request }: { readonly request: LanGroupAiRequest }) {
  const gt = useGT();
  // A pending request listed here was accepted; it waits for a project.
  const label: Record<LanGroupAiRequestStatus, string> = {
    pending: gt("Waiting for a project"),
    declined: gt("Declined", { $context: "AI request status" }),
    running: gt("Working", { $context: "AI request status" }),
    "awaiting-review": gt("Waiting for review"),
    done: gt("Done", { $context: "AI request status" }),
    failed: gt("Failed", { $context: "AI request status" }),
    withdrawn: gt("Withdrawn", { $context: "AI request status" }),
  };
  return (
    <div className="flex min-w-0 items-center gap-3 px-3 py-2.5 sm:px-4">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm text-foreground">{request.job.task.title}</span>
        <span className="truncate text-xs text-muted-foreground">
          {request.job.round > 0
            ? gt("{name} · {group} · round {round}", {
                name: request.job.requestedBy.name,
                group: request.job.groupName,
                round: request.job.round + 1,
              })
            : gt("{name} · {group}", {
                name: request.job.requestedBy.name,
                group: request.job.groupName,
              })}
        </span>
      </div>
      <Badge variant={STATUS_BADGE[request.status]}>{label[request.status]}</Badge>
    </div>
  );
}
