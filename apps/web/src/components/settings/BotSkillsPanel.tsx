import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  BotBehaviours,
  BotSkillSummary,
  BotSkillVersionSummary,
} from "@t3tools/contracts/botSkills";
import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { PlayIcon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const PROACTIVE_INTERVAL_PRESETS = [
  { minutes: 15, label: msg("Every 15 minutes") },
  { minutes: 30, label: msg("Every 30 minutes") },
  { minutes: 60, label: msg("Every hour") },
  { minutes: 240, label: msg("Every 4 hours") },
  { minutes: 720, label: msg("Every 12 hours") },
  { minutes: 1440, label: msg("Daily") },
  { minutes: 10080, label: msg("Weekly") },
] as const;

const SKILL_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

interface SkillDraft {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

const EMPTY_SKILL: SkillDraft = { name: "", description: "", body: "" };

/**
 * One bot's skills and built-in behaviours. Only the bot's owner (whoever may operate this
 * environment) saves, accepts or discards; a version the bot proposed waits here until then.
 */
export function BotSkillsPanel({
  environmentId,
  botId,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(botsEnvironment.skills({ environmentId, input: { botId } }));
  const accept = useAtomCommand(botsEnvironment.acceptSkill, {
    label: "accept bot skill",
    reportFailure: false,
  });
  const discard = useAtomCommand(botsEnvironment.discardSkill, {
    label: "discard bot skill",
    reportFailure: false,
  });
  const remove = useAtomCommand(botsEnvironment.removeSkill, {
    label: "remove bot skill",
    reportFailure: false,
  });
  const [failure, setFailure] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [inspecting, setInspecting] = useState<{
    readonly name: BotSkillSummary["name"];
    readonly version: number;
  } | null>(null);

  const report = (result: { readonly _tag: string }) => {
    if (result._tag === "Success") return;
    setFailure(botFailure(squashAtomCommandFailure(result as never)) ?? gt`The request failed.`);
  };
  const decide = async (
    command: typeof accept,
    skill: BotSkillSummary,
    version: BotSkillVersionSummary,
  ) => {
    setFailure(null);
    report(
      await command({
        environmentId,
        input: { botId, name: skill.name, version: version.version },
      }),
    );
  };

  if (query.data === null) {
    return (
      <p className="mt-2 text-xs text-muted-foreground">
        {query.isPending ? <T>Loading skills…</T> : (query.error ?? gt`The request failed.`)}
      </p>
    );
  }
  const { skills, behaviours } = query.data;
  return (
    <div className="mt-2 space-y-4 rounded-md border p-3">
      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}
      <section className="space-y-2" aria-label={gt`Skills`}>
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-medium">
            <T>Skills</T>
          </h4>
          <Button
            size="xs"
            variant="outline"
            disabled={!canOperate || adding}
            onClick={() => setAdding(true)}
          >
            <T>Add skill</T>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            The bot runs the version you accepted. A version the bot proposes waits here for you.
          </T>
        </p>
        {skills.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No skills yet</T>
          </p>
        ) : null}
        {skills.map((skill) => (
          <div key={skill.name} className="space-y-1 rounded border px-2 py-1.5">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs">{skill.name}</span>
              {skill.acceptedVersion === null ? (
                <Badge variant="outline">
                  <T>Not running</T>
                </Badge>
              ) : (
                <Badge variant="success">{gt`Runs v${{ version: skill.acceptedVersion }}`}</Badge>
              )}
              {skill.acceptedVersion !== null ? (
                <Button
                  className="ms-auto"
                  size="xs"
                  variant="ghost"
                  disabled={!canOperate}
                  onClick={() => {
                    setFailure(null);
                    void remove({ environmentId, input: { botId, name: skill.name } }).then(report);
                  }}
                >
                  <T>Stop using</T>
                </Button>
              ) : null}
            </div>
            <ul className="space-y-1">
              {skill.versions.map((version) => {
                const isInspecting =
                  inspecting?.name === skill.name && inspecting.version === version.version;
                return (
                  <li key={version.version} className="space-y-1.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono">{gt`v${{ version: version.version }}`}</span>
                      <span className="text-muted-foreground">
                        {version.proposedBy === "bot"
                          ? gt`proposed by the bot`
                          : gt`written by you`}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{version.description}</span>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          setInspecting(
                            isInspecting ? null : { name: skill.name, version: version.version },
                          )
                        }
                      >
                        {isInspecting ? <T>Hide</T> : <T>Inspect</T>}
                      </Button>
                      {version.status === "pending" ? (
                        <>
                          <Badge variant="warning">
                            <T>Waiting for you</T>
                          </Badge>
                          <Button
                            size="xs"
                            disabled={!canOperate}
                            onClick={() => void decide(accept, skill, version)}
                          >
                            <T>Accept</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!canOperate}
                            onClick={() => void decide(discard, skill, version)}
                          >
                            <T>Discard</T>
                          </Button>
                        </>
                      ) : version.status === "discarded" ? (
                        <Badge variant="outline">
                          <T>Discarded</T>
                        </Badge>
                      ) : null}
                    </div>
                    {isInspecting ? (
                      <SkillVersionPreview
                        environmentId={environmentId}
                        botId={botId}
                        name={skill.name}
                        version={version.version}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        {adding ? (
          <SkillEditor
            environmentId={environmentId}
            botId={botId}
            onClose={() => setAdding(false)}
          />
        ) : null}
      </section>
      <BehavioursEditor
        // A fresh form per saved state, so a save elsewhere shows here.
        key={JSON.stringify(behaviours)}
        environmentId={environmentId}
        botId={botId}
        initial={behaviours}
        canOperate={canOperate}
      />
    </div>
  );
}

function SkillVersionPreview({
  environmentId,
  botId,
  name,
  version,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly name: BotSkillSummary["name"];
  readonly version: number;
}) {
  const gt = useGT();
  const detail = useEnvironmentQuery(
    botsEnvironment.skillVersion({ environmentId, input: { botId, name, version } }),
  );
  if (detail.data === null) {
    return (
      <p className="rounded bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
        {detail.isPending ? <T>Loading skill…</T> : (detail.error ?? gt`The request failed.`)}
      </p>
    );
  }
  const { skill } = detail.data;
  return (
    <div className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-2.5">
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground">
        {skill.body}
      </pre>
      {skill.files.length > 0 ? (
        <div className="space-y-1.5 border-t border-border/50 pt-2">
          <p className="font-medium text-2xs text-muted-foreground">
            <T>Attached files</T>
          </p>
          {skill.files.map((file) => (
            <details key={file.path} className="rounded border border-border/50 bg-background/60">
              <summary className="cursor-pointer px-2 py-1 font-mono text-2xs">{file.path}</summary>
              <pre className="max-h-48 overflow-auto border-t border-border/40 px-2 py-1.5 whitespace-pre-wrap break-words font-mono text-2xs">
                {file.content}
              </pre>
            </details>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SkillEditor({
  environmentId,
  botId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const save = useAtomCommand(botsEnvironment.saveSkill, {
    label: "save bot skill",
    reportFailure: false,
  });
  const [draft, setDraft] = useState(EMPTY_SKILL);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const canSave =
    !saving && SKILL_NAME.test(draft.name) && draft.description.trim() !== "" && draft.body !== "";
  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setFailure(null);
    const result = await save({
      environmentId,
      input: {
        botId,
        name: draft.name,
        description: draft.description.trim(),
        body: draft.body,
        files: [],
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      onClose();
      return;
    }
    setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
  };
  return (
    <div className="space-y-2 rounded border p-2">
      <div className="space-y-1">
        <Label htmlFor={`skill-name-${botId}`}>
          <T>Name</T>
        </Label>
        <Input
          id={`skill-name-${botId}`}
          placeholder="weekly-report"
          value={draft.name}
          onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
        />
        <p className="text-2xs text-muted-foreground">
          <T>Lowercase words joined by hyphens. Saving an existing name adds a new version.</T>
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`skill-description-${botId}`}>
          <T>When to use it</T>
        </Label>
        <Input
          id={`skill-description-${botId}`}
          value={draft.description}
          onChange={(event) => setDraft({ ...draft, description: event.currentTarget.value })}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`skill-body-${botId}`}>
          <T>Instructions (Markdown)</T>
        </Label>
        <Textarea
          id={`skill-body-${botId}`}
          rows={6}
          value={draft.body}
          onChange={(event) => setDraft({ ...draft, body: event.currentTarget.value })}
        />
      </div>
      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={!canSave} onClick={() => void submit()}>
          <T>Save skill</T>
        </Button>
      </div>
    </div>
  );
}

function BehavioursEditor({
  environmentId,
  botId,
  initial,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly initial: BotBehaviours;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const setBehaviours = useAtomCommand(botsEnvironment.setBehaviours, {
    label: "save bot behaviours",
    reportFailure: false,
  });
  const runProactiveNow = useAtomCommand(botsEnvironment.runProactiveNow, {
    label: "run proactive check",
    reportFailure: false,
  });
  const [draft, setDraft] = useState(initial);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [runningProactive, setRunningProactive] = useState(false);
  const valid =
    Number.isInteger(draft.proactive.intervalMinutes) &&
    draft.proactive.intervalMinutes >= 15 &&
    draft.proactive.intervalMinutes <= 7 * 24 * 60 &&
    Number.isInteger(draft.checkIn.afterDays) &&
    draft.checkIn.afterDays >= 1 &&
    draft.checkIn.afterDays <= 365 &&
    (!draft.proactive.enabled || draft.proactive.instruction.trim() !== "");
  const changed = JSON.stringify(draft) !== JSON.stringify(initial);
  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setFailure(null);
    const result = await setBehaviours({ environmentId, input: { botId, behaviours: draft } });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    }
  };
  const triggerProactiveNow = async () => {
    if (!canOperate || runningProactive) return;
    setRunningProactive(true);
    setFailure(null);
    if (changed && valid) {
      const saved = await setBehaviours({ environmentId, input: { botId, behaviours: draft } });
      if (saved._tag !== "Success") {
        setRunningProactive(false);
        setFailure(botFailure(squashAtomCommandFailure(saved)) ?? gt`The request failed.`);
        return;
      }
    }
    const result = await runProactiveNow({ environmentId, input: { botId } });
    setRunningProactive(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Proactive check started`,
      description: gt`If anything needs your attention, this bot will post to its main chat.`,
    });
  };
  const intervalOptions = PROACTIVE_INTERVAL_PRESETS.some(
    (preset) => preset.minutes === draft.proactive.intervalMinutes,
  )
    ? PROACTIVE_INTERVAL_PRESETS.map((preset) => ({
        value: String(preset.minutes),
        label: messages(preset.label),
      }))
    : [
        ...PROACTIVE_INTERVAL_PRESETS.map((preset) => ({
          value: String(preset.minutes),
          label: messages(preset.label),
        })),
        {
          value: String(draft.proactive.intervalMinutes),
          label: gt`Every ${{ minutes: draft.proactive.intervalMinutes }} min`,
        },
      ];
  const selectedIntervalLabel =
    intervalOptions.find((option) => option.value === String(draft.proactive.intervalMinutes))
      ?.label ?? gt`Every ${{ minutes: draft.proactive.intervalMinutes }} min`;
  return (
    <section className="space-y-3" aria-label={gt`Built-in behaviours`}>
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">
          <T>Built-in behaviours</T>
        </h4>
        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate || runningProactive}
          onClick={() => void triggerProactiveNow()}
        >
          <PlayIcon aria-hidden className="size-3" />
          {runningProactive ? <T>Checking…</T> : <T>Run check now</T>}
        </Button>
      </div>
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={draft.proactive.enabled}
            disabled={!canOperate}
            onCheckedChange={(checked) =>
              setDraft({ ...draft, proactive: { ...draft.proactive, enabled: Boolean(checked) } })
            }
          />
          <T>Proactive work</T>
        </label>
        {draft.proactive.enabled ? (
          <div className="space-y-2 ps-8">
            <div className="flex items-center gap-2 text-xs">
              <Label htmlFor={`proactive-interval-${botId}`}>
                <T>Cadence</T>
              </Label>
              <Select
                disabled={!canOperate}
                value={String(draft.proactive.intervalMinutes)}
                onValueChange={(value) => {
                  const parsed = Number(value);
                  if (Number.isInteger(parsed) && parsed >= 15) {
                    setDraft({
                      ...draft,
                      proactive: { ...draft.proactive, intervalMinutes: parsed },
                    });
                  }
                }}
              >
                <SelectTrigger
                  id={`proactive-interval-${botId}`}
                  size="sm"
                  className="w-40"
                  aria-label={gt`Proactive cadence`}
                >
                  <SelectValue>{selectedIntervalLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {intervalOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <Textarea
              aria-label={gt`What to do each time`}
              rows={3}
              placeholder={gt`Look over open tickets and post anything that needs attention.`}
              value={draft.proactive.instruction}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  proactive: { ...draft.proactive, instruction: event.currentTarget.value },
                })
              }
            />
            <p className="text-2xs text-muted-foreground">
              <T>
                Runs quietly in the background. Calls <code>t3_bot_message_owner</code> when
                something is ready for you, or stays silent with <code>NO_ACTION</code>.{" "}
                <Var>{"{{bot}}"}</Var> and <Var>{"{{date}}"}</Var> are filled in each time.
              </T>
            </p>
          </div>
        ) : null}
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={draft.intro.enabled}
            disabled={!canOperate}
            onCheckedChange={(checked) =>
              setDraft({ ...draft, intro: { enabled: Boolean(checked) } })
            }
          />
          <T>Introduce itself the first time someone writes</T>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={draft.checkIn.enabled}
            disabled={!canOperate}
            onCheckedChange={(checked) =>
              setDraft({ ...draft, checkIn: { ...draft.checkIn, enabled: Boolean(checked) } })
            }
          />
          <T>Check in when someone has gone quiet</T>
        </label>
        {draft.checkIn.enabled ? (
          <div className="flex items-center gap-2 ps-8 text-xs">
            <Label htmlFor={`check-in-days-${botId}`}>
              <T>After (days)</T>
            </Label>
            <Input
              id={`check-in-days-${botId}`}
              className="w-20"
              type="number"
              min={1}
              max={365}
              value={draft.checkIn.afterDays}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  checkIn: { ...draft.checkIn, afterDays: Number(event.currentTarget.value) },
                })
              }
            />
          </div>
        ) : null}
      </div>
      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}
      {changed ? (
        <div className="flex justify-end gap-2">
          <Button size="xs" variant="ghost" onClick={() => setDraft(initial)}>
            <T>Cancel</T>
          </Button>
          <Button
            size="xs"
            disabled={!canOperate || !valid || saving}
            onClick={() => void submit()}
          >
            <T>Save behaviours</T>
          </Button>
        </div>
      ) : null}
    </section>
  );
}
