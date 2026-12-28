import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type { BotSkillName } from "@t3tools/contracts/botSkills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ScheduledTask,
  ScheduledTaskOutput,
  ScheduledTaskUpsertInput,
  ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts/scheduledTask";
import { T, msg, useGT, useLocale, useMessages, type Msg } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { weekdayShortLabel } from "../settings/scheduledTasksSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

type TriggerType =
  | "interval"
  | "fixed_time"
  | "once"
  | "webhook"
  | "slack_message"
  | "slack_mention"
  | "github"
  | "gmail_received";

type OutputMode =
  | "none"
  | "slack_channel"
  | "slack_trigger"
  | "pr_trigger"
  | "pr_target"
  | "team_relay";

const GITHUB_EVENTS = [
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "check_run",
  "check_suite",
  "workflow_run",
  "status",
  "push",
] as const;

type GitHubEvent = (typeof GITHUB_EVENTS)[number];

interface RoutineDraft {
  readonly title: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly triggerType: TriggerType;
  readonly intervalMinutes: string;
  readonly timeOfDay: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly timeZone: string;
  readonly onceRunAt: string;
  readonly slackChannel: string;
  readonly slackKeyword: string;
  readonly slackRegex: string;
  readonly githubEvents: ReadonlyArray<GitHubEvent>;
  readonly githubRepos: string;
  readonly githubBranches: string;
  readonly githubActions: string;
  readonly githubSecret: string;
  readonly gmailFrom: string;
  readonly gmailSubject: string;
  readonly outputMode: OutputMode;
  readonly outputSlackChannel: string;
  readonly outputPrRepo: string;
  readonly outputPrNumber: string;
  readonly outputTeamRelayGroupId: string;
  readonly costCapUsd: string;
  readonly selectedSkills: ReadonlyArray<BotSkillName> | null;
}

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const splitComma = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

function defaultRunAt(): string {
  const date = new Date(Date.now() + 60 * 60_000);
  date.setSeconds(0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toLocalInputValue(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return defaultRunAt();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function initialOutputDraft(outputs: ReadonlyArray<ScheduledTaskOutput> | undefined): {
  outputMode: OutputMode;
  outputSlackChannel: string;
  outputPrRepo: string;
  outputPrNumber: string;
  outputTeamRelayGroupId: string;
} {
  const first = outputs?.[0];
  if (!first || first.type === "none") {
    return {
      outputMode: "none",
      outputSlackChannel: "",
      outputPrRepo: "",
      outputPrNumber: "",
      outputTeamRelayGroupId: "",
    };
  }
  if (first.type === "slack_post") {
    return {
      outputMode: first.thread === "trigger" ? "slack_trigger" : "slack_channel",
      outputSlackChannel: first.channel ?? "",
      outputPrRepo: "",
      outputPrNumber: "",
      outputTeamRelayGroupId: "",
    };
  }
  if (first.type === "pr_comment") {
    return {
      outputMode: first.repo ? "pr_target" : "pr_trigger",
      outputSlackChannel: "",
      outputPrRepo: first.repo ?? "",
      outputPrNumber: first.pr ? String(first.pr) : "",
      outputTeamRelayGroupId: "",
    };
  }
  return {
    outputMode: "team_relay",
    outputSlackChannel: "",
    outputPrRepo: "",
    outputPrNumber: "",
    outputTeamRelayGroupId: first.groupId,
  };
}

function taskToRoutineDraft(task: ScheduledTask | null): RoutineDraft {
  const baseOutput = initialOutputDraft(task?.outputs);
  if (task === null) {
    return {
      title: "",
      prompt: "",
      enabled: true,
      triggerType: "fixed_time",
      intervalMinutes: "60",
      timeOfDay: "09:00",
      weekdays: [1, 2, 3, 4, 5],
      timeZone: "",
      onceRunAt: defaultRunAt(),
      slackChannel: "",
      slackKeyword: "",
      slackRegex: "",
      githubEvents: ["pull_request"],
      githubRepos: "",
      githubBranches: "",
      githubActions: "",
      githubSecret: "",
      gmailFrom: "",
      gmailSubject: "",
      ...baseOutput,
      costCapUsd: "",
      selectedSkills: null,
    };
  }
  const s = task.schedule;
  return {
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    triggerType: s.type,
    intervalMinutes:
      s.type === "interval" ? String(Math.max(1, Math.round(s.everyMs / 60_000))) : "60",
    timeOfDay: s.type === "fixed_time" ? s.timeOfDay : "09:00",
    weekdays: s.type === "fixed_time" ? [...(s.weekdays ?? [])] : [1, 2, 3, 4, 5],
    timeZone: task.timeZone ?? "",
    onceRunAt: s.type === "once" ? toLocalInputValue(s.runAt) : defaultRunAt(),
    slackChannel:
      s.type === "slack_message" ? s.channel : s.type === "slack_mention" ? (s.channel ?? "") : "",
    slackKeyword: s.type === "slack_message" ? (s.keyword ?? "") : "",
    slackRegex: s.type === "slack_message" ? (s.regex ?? "") : "",
    githubEvents: s.type === "github" ? [...s.events] : ["pull_request"],
    githubRepos: s.type === "github" ? (s.repos ?? []).join(", ") : "",
    githubBranches: s.type === "github" ? (s.branches ?? []).join(", ") : "",
    githubActions: s.type === "github" ? (s.actions ?? []).join(", ") : "",
    githubSecret: "",
    gmailFrom: s.type === "gmail_received" ? (s.from ?? "") : "",
    gmailSubject: s.type === "gmail_received" ? (s.subjectContains ?? "") : "",
    ...baseOutput,
    costCapUsd: task.costCapUsd === undefined ? "" : String(task.costCapUsd),
    selectedSkills: task.skills ? [...task.skills] : null,
  };
}

function buildSchedule(bot: Bot, draft: RoutineDraft): ScheduledTaskUpsertSchedule | string | Msg {
  switch (draft.triggerType) {
    case "interval": {
      const minutes = Number(draft.intervalMinutes);
      if (!Number.isFinite(minutes) || minutes < 1) return msg`Interval must be at least 1 minute.`;
      return { type: "interval", everyMs: Math.round(minutes * 60_000) };
    }
    case "fixed_time": {
      const time = draft.timeOfDay.trim();
      if (!/^([01]?\d|2[0-3]):([0-5]\d)$/.test(time)) return msg`Enter time as HH:MM (24-hour).`;
      return {
        type: "fixed_time",
        timeOfDay: time,
        ...(draft.weekdays.length > 0 && draft.weekdays.length < 7
          ? { weekdays: [...draft.weekdays].toSorted((a, b) => a - b) }
          : {}),
      };
    }
    case "once": {
      const parsed = new Date(draft.onceRunAt);
      if (Number.isNaN(parsed.getTime())) return msg`Choose a valid date and time.`;
      return { type: "once", runAt: parsed.toISOString() };
    }
    case "webhook":
      return { type: "webhook" };
    case "slack_message": {
      const channel = draft.slackChannel.trim();
      if (channel === "") return msg`Enter a Slack channel ID (for example C0123ABCD).`;
      return {
        type: "slack_message",
        botId: bot.id,
        channel,
        ...(draft.slackKeyword.trim() === "" ? {} : { keyword: draft.slackKeyword.trim() }),
        ...(draft.slackRegex.trim() === "" ? {} : { regex: draft.slackRegex.trim() }),
      };
    }
    case "slack_mention":
      return {
        type: "slack_mention",
        botId: bot.id,
        ...(draft.slackChannel.trim() === "" ? {} : { channel: draft.slackChannel.trim() }),
      };
    case "github": {
      if (draft.githubEvents.length === 0) return msg`Choose at least one GitHub event.`;
      const repos = splitComma(draft.githubRepos);
      const branches = splitComma(draft.githubBranches);
      const actions = splitComma(draft.githubActions);
      return {
        type: "github",
        events: [...draft.githubEvents],
        ...(repos.length === 0 ? {} : { repos }),
        ...(branches.length === 0 ? {} : { branches }),
        ...(actions.length === 0 ? {} : { actions }),
        ...(draft.githubSecret.trim() === "" ? {} : { secret: draft.githubSecret.trim() }),
      };
    }
    case "gmail_received":
      return {
        type: "gmail_received",
        botId: bot.id,
        ...(draft.gmailFrom.trim() === "" ? {} : { from: draft.gmailFrom.trim() }),
        ...(draft.gmailSubject.trim() === "" ? {} : { subjectContains: draft.gmailSubject.trim() }),
      };
  }
}

function buildOutputs(
  bot: Bot,
  draft: RoutineDraft,
): ReadonlyArray<ScheduledTaskOutput> | string | Msg {
  switch (draft.outputMode) {
    case "none":
      return [];
    case "slack_trigger":
      return [{ type: "slack_post", botId: bot.id, thread: "trigger" }];
    case "slack_channel": {
      const channel = draft.outputSlackChannel.trim();
      if (channel === "") return msg`Enter a Slack channel ID for the output.`;
      return [{ type: "slack_post", botId: bot.id, channel }];
    }
    case "pr_trigger":
      return [{ type: "pr_comment" }];
    case "pr_target": {
      const repo = draft.outputPrRepo.trim();
      const pr = Number(draft.outputPrNumber);
      if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !Number.isInteger(pr) || pr <= 0) {
        return msg`Enter a repository (owner/name) and PR number.`;
      }
      return [{ type: "pr_comment", repo, pr }];
    }
    case "team_relay": {
      const groupId = draft.outputTeamRelayGroupId.trim();
      if (groupId === "") return msg`Enter a Team Relay channel or conversation ID.`;
      return [{ type: "team_relay_post", botId: bot.id, groupId }];
    }
  }
}

/** Create or edit one of a bot's routines (scheduled or event-triggered tasks). */
export function BotRoutineEditor({
  environmentId,
  bot,
  task,
  availableSkills,
  onClose,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly task: ScheduledTask | null;
  readonly availableSkills: ReadonlyArray<BotSkillName>;
  readonly onClose: () => void;
  readonly onSaved?: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const [draft, setDraft] = useState<RoutineDraft>(() => taskToRoutineDraft(task));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const upsert = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "save bot routine",
    reportFailure: false,
  });

  const set = (patch: Partial<RoutineDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const toggleWeekday = (day: number) => {
    const next = draft.weekdays.includes(day)
      ? draft.weekdays.filter((entry) => entry !== day)
      : [...draft.weekdays, day];
    set({ weekdays: next });
  };

  const toggleGitHubEvent = (eventName: GitHubEvent) => {
    const next = draft.githubEvents.includes(eventName)
      ? draft.githubEvents.filter((entry) => entry !== eventName)
      : [...draft.githubEvents, eventName];
    set({ githubEvents: next });
  };

  const toggleSkill = (name: BotSkillName) => {
    const current = draft.selectedSkills ?? availableSkills;
    const next = current.includes(name)
      ? current.filter((entry) => entry !== name)
      : [...current, name];
    set({ selectedSkills: next.length === availableSkills.length ? null : next });
  };

  const triggerLabels: Record<TriggerType, string> = {
    fixed_time: gt`Fixed time`,
    interval: gt`Interval`,
    once: gt`One-time`,
    webhook: gt`Webhook`,
    slack_message: gt`Slack message`,
    slack_mention: gt`Slack mention`,
    github: gt`GitHub event`,
    gmail_received: gt`Gmail received`,
  };

  const outputLabels: Record<OutputMode, string> = {
    none: gt`None (keep in thread)`,
    slack_trigger: gt`Reply in triggering Slack thread`,
    slack_channel: gt`Post to Slack channel`,
    pr_trigger: gt`Comment on triggering PR`,
    pr_target: gt`Comment on specific PR`,
    team_relay: gt`Post to Team Relay channel`,
  };

  const promptHint =
    draft.triggerType === "slack_message" || draft.triggerType === "slack_mention"
      ? gt`You can use {{body.text}} in the prompt.`
      : draft.triggerType === "gmail_received"
        ? gt`You can use {{body.from}}, {{body.subject}} and {{body.snippet}}.`
        : draft.triggerType === "github" || draft.triggerType === "webhook"
          ? gt`You can use {{body.path}} and {{headers.name}} placeholders.`
          : gt`What this bot should do whenever the routine runs.`;

  const canSave = !saving && draft.title.trim() !== "" && draft.prompt.trim() !== "";

  const submit = async () => {
    if (!canSave) return;
    setFailure(null);
    const schedule = buildSchedule(bot, draft);
    if (typeof schedule === "string" || !("type" in schedule)) {
      setFailure(messages(schedule));
      return;
    }
    const outputs = buildOutputs(bot, draft);
    if (!Array.isArray(outputs)) {
      setFailure(messages(outputs as string | Msg));
      return;
    }
    let costCapUsd: number | undefined;
    if (draft.costCapUsd.trim() !== "") {
      const parsed = Number(draft.costCapUsd.trim().replace(/^\$/, ""));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setFailure(gt`Per-run cost cap must be a positive USD amount.`);
        return;
      }
      costCapUsd = parsed;
    }
    setSaving(true);
    const input: ScheduledTaskUpsertInput = {
      ...(task ? { id: task.id } : {}),
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      enabled: draft.enabled,
      schedule,
      projectId: bot.projectId,
      workspaceStrategy: bot.workspaceStrategy,
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      interactionMode: "default",
      botId: bot.id,
      ...(draft.timeZone.trim() === "" ? {} : { timeZone: draft.timeZone.trim() }),
      ...(costCapUsd === undefined ? {} : { costCapUsd }),
      ...(draft.selectedSkills === null ? { skills: null } : { skills: [...draft.selectedSkills] }),
      outputs: [...outputs],
    };
    const result = await upsert({ environmentId, input });
    setSaving(false);
    if (result._tag === "Success") {
      onSaved?.();
      onClose();
      return;
    }
    setFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
        gt`Could not save the routine.`,
    );
  };

  return (
    <div className="space-y-4 rounded-lg border border-border/80 bg-card/60 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{task ? <T>Edit routine</T> : <T>New routine</T>}</h3>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch
            checked={draft.enabled}
            onCheckedChange={(checked) => set({ enabled: Boolean(checked) })}
            aria-label={gt`Enable routine`}
          />
          <T>Enabled</T>
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="routine-title">
            <T>Title</T>
          </Label>
          <Input
            id="routine-title"
            placeholder={gt`Morning triage`}
            value={draft.title}
            onChange={(event) => set({ title: event.currentTarget.value })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="routine-trigger">
            <T>Trigger</T>
          </Label>
          <Select
            value={draft.triggerType}
            onValueChange={(value) => value && set({ triggerType: value as TriggerType })}
          >
            <SelectTrigger size="sm" id="routine-trigger">
              <SelectValue>{triggerLabels[draft.triggerType]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(Object.keys(triggerLabels) as ReadonlyArray<TriggerType>).map((key) => (
                <SelectItem key={key} value={key} label={triggerLabels[key]}>
                  {triggerLabels[key]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>

      {draft.triggerType === "interval" ? (
        <div className="space-y-1.5">
          <Label htmlFor="routine-interval">
            <T>Run every (minutes)</T>
          </Label>
          <Input
            id="routine-interval"
            type="number"
            min={1}
            value={draft.intervalMinutes}
            onChange={(event) => set({ intervalMinutes: event.currentTarget.value })}
          />
        </div>
      ) : null}

      {draft.triggerType === "fixed_time" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="routine-time">
              <T>Time (24h HH:MM)</T>
            </Label>
            <Input
              id="routine-time"
              placeholder="09:00"
              value={draft.timeOfDay}
              onChange={(event) => set({ timeOfDay: event.currentTarget.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="routine-timezone">
              <T>Time zone (optional)</T>
            </Label>
            <Input
              id="routine-timezone"
              // oxlint-disable-next-line t3code/no-untranslated-copy -- IANA time zone identifier
              placeholder="America/New_York"
              value={draft.timeZone}
              onChange={(event) => set({ timeZone: event.currentTarget.value })}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>
              <T>Days</T>
            </Label>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_ORDER.map((day) => {
                const active = draft.weekdays.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    onClick={() => toggleWeekday(day)}
                    className="cursor-pointer"
                  >
                    <Badge variant={active ? "default" : "outline"}>
                      {weekdayShortLabel(day, locale)}
                    </Badge>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {draft.triggerType === "once" ? (
        <div className="space-y-1.5">
          <Label htmlFor="routine-once">
            <T>Run at</T>
          </Label>
          <Input
            id="routine-once"
            type="datetime-local"
            value={draft.onceRunAt}
            onChange={(event) => set({ onceRunAt: event.currentTarget.value })}
          />
        </div>
      ) : null}

      {draft.triggerType === "slack_message" ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="routine-slack-channel">
              <T>Slack channel ID</T>
            </Label>
            <Input
              id="routine-slack-channel"
              placeholder="C0123ABCD"
              value={draft.slackChannel}
              onChange={(event) => set({ slackChannel: event.currentTarget.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="routine-slack-keyword">
              <T>Keyword filter (optional)</T>
            </Label>
            <Input
              id="routine-slack-keyword"
              value={draft.slackKeyword}
              onChange={(event) => set({ slackKeyword: event.currentTarget.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="routine-slack-regex">
              <T>Regex filter (optional)</T>
            </Label>
            <Input
              id="routine-slack-regex"
              value={draft.slackRegex}
              onChange={(event) => set({ slackRegex: event.currentTarget.value })}
            />
          </div>
        </div>
      ) : null}

      {draft.triggerType === "slack_mention" ? (
        <div className="space-y-1.5">
          <Label htmlFor="routine-slack-mention-channel">
            <T>Slack channel ID (optional, blank for any channel)</T>
          </Label>
          <Input
            id="routine-slack-mention-channel"
            placeholder="C0123ABCD"
            value={draft.slackChannel}
            onChange={(event) => set({ slackChannel: event.currentTarget.value })}
          />
        </div>
      ) : null}

      {draft.triggerType === "github" ? (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>
              <T>GitHub events</T>
            </Label>
            <div className="flex flex-wrap gap-1.5">
              {GITHUB_EVENTS.map((eventName) => {
                const active = draft.githubEvents.includes(eventName);
                return (
                  <button
                    key={eventName}
                    type="button"
                    onClick={() => toggleGitHubEvent(eventName)}
                    className="cursor-pointer"
                  >
                    <Badge variant={active ? "default" : "outline"}>{eventName}</Badge>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="routine-gh-repos">
                <T>Repositories (comma-separated, optional)</T>
              </Label>
              <Input
                id="routine-gh-repos"
                placeholder="owner/repo"
                value={draft.githubRepos}
                onChange={(event) => set({ githubRepos: event.currentTarget.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="routine-gh-branches">
                <T>Branches (comma-separated, optional)</T>
              </Label>
              <Input
                id="routine-gh-branches"
                placeholder="main"
                value={draft.githubBranches}
                onChange={(event) => set({ githubBranches: event.currentTarget.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="routine-gh-actions">
                <T>Actions (comma-separated, optional)</T>
              </Label>
              <Input
                id="routine-gh-actions"
                // oxlint-disable-next-line t3code/no-untranslated-copy -- GitHub webhook action names
                placeholder="opened, synchronize"
                value={draft.githubActions}
                onChange={(event) => set({ githubActions: event.currentTarget.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="routine-gh-secret">
                <T>Webhook secret (optional)</T>
              </Label>
              <Input
                id="routine-gh-secret"
                type="password"
                autoComplete="off"
                placeholder={task ? gt`Leave empty to keep stored secret` : ""}
                value={draft.githubSecret}
                onChange={(event) => set({ githubSecret: event.currentTarget.value })}
              />
            </div>
          </div>
        </div>
      ) : null}

      {draft.triggerType === "gmail_received" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="routine-gmail-from">
              <T>Sender contains (optional)</T>
            </Label>
            <Input
              id="routine-gmail-from"
              placeholder="alerts@company.com"
              value={draft.gmailFrom}
              onChange={(event) => set({ gmailFrom: event.currentTarget.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="routine-gmail-subject">
              <T>Subject contains (optional)</T>
            </Label>
            <Input
              id="routine-gmail-subject"
              value={draft.gmailSubject}
              onChange={(event) => set({ gmailSubject: event.currentTarget.value })}
            />
          </div>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor="routine-prompt">
          <T>Prompt</T>
        </Label>
        <Textarea
          id="routine-prompt"
          rows={4}
          placeholder={promptHint}
          value={draft.prompt}
          onChange={(event) => set({ prompt: event.target.value })}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="routine-output">
            <T>Output destination</T>
          </Label>
          <Select
            value={draft.outputMode}
            onValueChange={(value) => value && set({ outputMode: value as OutputMode })}
          >
            <SelectTrigger size="sm" id="routine-output">
              <SelectValue>{outputLabels[draft.outputMode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(Object.keys(outputLabels) as ReadonlyArray<OutputMode>).map((key) => (
                <SelectItem key={key} value={key} label={outputLabels[key]}>
                  {outputLabels[key]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="routine-cost-cap">
            <T>Per-run cost cap (USD, optional)</T>
          </Label>
          <Input
            id="routine-cost-cap"
            inputMode="decimal"
            placeholder={gt`Use bot default`}
            value={draft.costCapUsd}
            onChange={(event) => set({ costCapUsd: event.currentTarget.value })}
          />
        </div>
      </div>

      {draft.outputMode === "slack_channel" ? (
        <div className="space-y-1.5">
          <Label htmlFor="routine-out-slack">
            <T>Output Slack channel ID</T>
          </Label>
          <Input
            id="routine-out-slack"
            placeholder="C0123ABCD"
            value={draft.outputSlackChannel}
            onChange={(event) => set({ outputSlackChannel: event.currentTarget.value })}
          />
        </div>
      ) : null}

      {draft.outputMode === "pr_target" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="routine-out-pr-repo">
              <T>Repository (owner/name)</T>
            </Label>
            <Input
              id="routine-out-pr-repo"
              placeholder="owner/repo"
              value={draft.outputPrRepo}
              onChange={(event) => set({ outputPrRepo: event.currentTarget.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="routine-out-pr-number">
              <T>PR number</T>
            </Label>
            <Input
              id="routine-out-pr-number"
              type="number"
              min={1}
              value={draft.outputPrNumber}
              onChange={(event) => set({ outputPrNumber: event.currentTarget.value })}
            />
          </div>
        </div>
      ) : null}

      {draft.outputMode === "team_relay" ? (
        <div className="space-y-1.5">
          <Label htmlFor="routine-out-relay">
            <T>Team Relay channel ID</T>
          </Label>
          <Input
            id="routine-out-relay"
            value={draft.outputTeamRelayGroupId}
            onChange={(event) => set({ outputTeamRelayGroupId: event.currentTarget.value })}
          />
        </div>
      ) : null}

      {availableSkills.length > 0 ? (
        <div className="space-y-1.5">
          <Label>
            <T>Loaded skills</T>
          </Label>
          <div className="flex flex-wrap gap-1.5">
            {availableSkills.map((name) => {
              const active = draft.selectedSkills === null || draft.selectedSkills.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  onClick={() => toggleSkill(name)}
                  className="cursor-pointer"
                >
                  <Badge variant={active ? "default" : "outline"}>{name}</Badge>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" disabled={!canSave} onClick={() => void submit()}>
          {task ? <T>Save routine</T> : <T>Create routine</T>}
        </Button>
      </div>
    </div>
  );
}
