/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
import {
  botDraftToRecordInput,
  botMachineChoices,
  botPlacementForm,
  botPlacementFromForm,
  botPlacementNote,
  botProviderSupport,
  draftFromBotRecord,
  morningBriefDraft,
  emptyBotDraft,
  isStaleBotSave,
  type BotFormDraft,
  type BotPlacementForm,
  type BotProviderSupportOptions,
} from "@t3tools/client-runtime/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  type BotDeliver,
  type BotRecord,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { InfoIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "../../state/server";
import { yourMachines } from "../settings/YourMachinesSettings";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

const RUNS_ON_LABELS: Record<BotPlacementForm["runsOn"], string> = {
  any: "Any",
  macos: "macOS",
  linux: "Linux",
};

const DELIVER_OPTIONS: ReadonlyArray<{
  readonly value: BotDeliver;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    value: "answer",
    label: "Answer in room",
    hint: "Reply directly in the room without pushing code.",
  },
  { value: "branch", label: "Push branch", hint: "Commit changes and push a branch for review." },
  { value: "pr", label: "Open pull request", hint: "Push a branch and open a pull request." },
];

function defaultModelFor(provider: ServerProvider | undefined): string {
  if (!provider) return "";
  return provider.models.find((model) => model.isDefault)?.slug ?? provider.models[0]?.slug ?? "";
}

function pickInitialProvider(
  providers: ReadonlyArray<ServerProvider>,
  supportOptions?: BotProviderSupportOptions,
): ServerProvider | undefined {
  const supported = providers.filter(
    (provider) => provider.enabled && botProviderSupport(provider, supportOptions).supported,
  );
  return (
    supported.find((provider) => botProviderSupport(provider, supportOptions).holdsCeiling) ??
    supported[0] ??
    providers.find((provider) => botProviderSupport(provider, supportOptions).supported)
  );
}

function modelPlaceholderFor(
  provider: ServerProvider | undefined,
  supportOptions?: BotProviderSupportOptions,
): string {
  if (!provider) return "model-slug";
  const support = botProviderSupport(provider, supportOptions);
  if (support.kind === "antigravity") return "gemini-3-pro";
  if (provider.driver === "claudeAgent") return "claude-sonnet-4-5";
  return "model-slug";
}

function providerDisplayName(provider: ServerProvider): string {
  return provider.displayName ?? String(provider.instanceId);
}

function FormField({
  id,
  label,
  hint,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function BotFormDialog({
  environmentId,
  project,
  providers,
  ceilingInstanceIds,
  existing,
  existingRevision,
  onClose,
  onSaved,
  onReload,
  brief,
}: {
  readonly environmentId: EnvironmentId;
  readonly project: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly ceilingInstanceIds?: ReadonlyArray<string> | undefined;
  readonly existing: BotRecord | null;
  /** The list's revision of `existing`: a save made after the bot changed is refused, and offers a reload. */
  readonly existingRevision?: string | undefined;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  readonly onReload?: (() => void) | undefined;
  /** The morning brief's template (fork/workflows/BOTS.md): the form starts filled in, walled to these servers. */
  readonly brief?:
    | { readonly servers: Readonly<Record<string, { readonly enabled: boolean }>> }
    | undefined;
}) {
  const supportOptions: BotProviderSupportOptions | undefined =
    ceilingInstanceIds !== undefined ? { ceilingInstanceIds } : undefined;
  const initialProvider = pickInitialProvider(providers, supportOptions);
  const initialAgent = {
    instanceId: initialProvider ? String(initialProvider.instanceId) : "",
    model: defaultModelFor(initialProvider),
    holdsCeiling: initialProvider
      ? botProviderSupport(initialProvider, supportOptions).holdsCeiling
      : true,
  };
  // Prefill only: nothing is saved until Save, and the brief's wall is what the project already has.
  const [template] = useState(() =>
    brief === undefined || existing !== null
      ? null
      : morningBriefDraft({ ...initialAgent, servers: brief.servers }),
  );
  const [draft, setDraft] = useState<BotFormDraft>(() =>
    existing ? draftFromBotRecord(existing) : (template?.draft ?? emptyBotDraft(initialAgent)),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const setBot = useAtomCommand(serverEnvironment.setBot);
  const machinesQuery = useEnvironmentQuery(yourMachines({ environmentId, input: {} }));

  const selectedProvider = providers.find(
    (provider) => String(provider.instanceId) === draft.instanceId,
  );
  const support = selectedProvider
    ? botProviderSupport(selectedProvider, supportOptions)
    : draft.instanceId.trim() !== ""
      ? botProviderSupport({ driver: "acpRegistry", instanceId: draft.instanceId }, supportOptions)
      : null;

  const sortedProviders = [
    ...providers.filter((provider) => botProviderSupport(provider, supportOptions).supported),
    ...providers.filter((provider) => !botProviderSupport(provider, supportOptions).supported),
  ];
  const models = selectedProvider?.models ?? [];
  const hasModelInList = models.some((model) => model.slug === draft.model);

  const update = (patch: Partial<BotFormDraft>) => {
    setError(null);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const selectProvider = (nextInstanceId: string) => {
    const nextProvider = providers.find(
      (provider) => String(provider.instanceId) === nextInstanceId,
    );
    const nextSupport = nextProvider ? botProviderSupport(nextProvider, supportOptions) : null;
    update({
      instanceId: nextInstanceId,
      model: defaultModelFor(nextProvider),
      taskUsdMode: nextSupport?.holdsCeiling ? "capped" : "none",
    });
  };

  const submit = () => {
    if (saving) return;
    const built = botDraftToRecordInput(draft, project, selectedProvider, supportOptions);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    if (
      !canWriteSourceControl &&
      (built.record.deliver === "branch" || built.record.deliver === "pr")
    ) {
      setError(
        "Source-control write permission is required to save bots that push branches or open pull requests.",
      );
      return;
    }
    setSaving(true);
    setError(null);
    void setBot({
      environmentId,
      input: {
        name: built.name,
        record: built.record,
        ...(existingRevision === undefined ? {} : { expectedRevision: existingRevision }),
      },
    }).then((result) => {
      setSaving(false);
      if (AsyncResult.isFailure(result)) {
        if (isAtomCommandInterrupted(result)) return;
        const failure = squashAtomCommandFailure(result);
        setStale(isStaleBotSave(failure));
        setError(failure instanceof Error ? failure.message : String(failure));
        return;
      }
      onSaved();
      onClose();
    });
  };

  const deliverOption =
    DELIVER_OPTIONS.find((option) => option.value === draft.deliver) ?? DELIVER_OPTIONS[0]!;

  // Where its runs go (fork/workflows/BOTS.md, "Placement"): the best machine, this server, or a linked machine.
  const placement = botPlacementForm(draft.placement);
  const machineChoices = botMachineChoices(
    machinesQuery.data?.machines ?? [],
    draft.placement?.machine,
  );
  const machineChoice =
    machineChoices.find((choice) => choice.value === placement.machine) ?? machineChoices[0]!;
  const placementNote = botPlacementNote(placement, draft.deliver, draft.tools !== undefined);
  const setPlacement = (patch: Partial<BotPlacementForm>) =>
    update({ placement: botPlacementFromForm({ ...placement, ...patch }) });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {existing
              ? `Edit @${existing.name}`
              : template
                ? "Set up the morning brief"
                : "Add bot"}
          </DialogTitle>
          <DialogDescription>
            {existing
              ? "Changes take effect on the next task this bot starts."
              : template
                ? "@brief reads what changed overnight and answers in the room. Nothing is saved until you press Save; then its 07:30 schedule opens for you to save too."
                : "Give a bot a role, agent, delivery mode, and daily cap for this project."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="bot-record-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            {template?.wallNote ? (
              <Alert variant="warning">
                <InfoIcon />
                <AlertDescription>{template.wallNote}</AlertDescription>
              </Alert>
            ) : template ? (
              <Alert>
                <InfoIcon />
                <AlertDescription>
                  {`It reads only ${draft.tools?.mcp.join(" and ")}, nothing else of the project's.`}
                </AlertDescription>
              </Alert>
            ) : null}
            <FormField
              id="bot-name"
              label="Name"
              hint={
                existing
                  ? "Bot names cannot be changed while editing; delete and add a new bot to rename."
                  : 'Lowercase slug used for @mentions (for example, "docs" or "triage").'
              }
            >
              <Input
                id="bot-name"
                placeholder="docs"
                value={draft.name}
                disabled={existing !== null}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={32}
                autoFocus={existing === null}
              />
            </FormField>

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField id="bot-agent" label="Agent">
                <Select
                  value={draft.instanceId || null}
                  onValueChange={(value) => {
                    if (value !== null) selectProvider(value);
                  }}
                >
                  <SelectTrigger id="bot-agent" aria-label="Agent">
                    <SelectValue placeholder="Choose an agent">
                      {selectedProvider
                        ? providerDisplayName(selectedProvider)
                        : draft.instanceId || "Choose an agent"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {!selectedProvider && draft.instanceId ? (
                      <SelectItem value={draft.instanceId}>{draft.instanceId}</SelectItem>
                    ) : null}
                    {sortedProviders.map((provider) => {
                      const info = botProviderSupport(provider, supportOptions);
                      const label = providerDisplayName(provider);
                      return (
                        <SelectItem
                          key={provider.instanceId}
                          value={String(provider.instanceId)}
                          disabled={!info.supported}
                        >
                          {info.supported ? label : `${label} (unsupported)`}
                        </SelectItem>
                      );
                    })}
                  </SelectPopup>
                </Select>
              </FormField>

              <FormField id="bot-model" label="Model">
                {models.length > 0 ? (
                  <Select
                    value={draft.model || null}
                    onValueChange={(value) => {
                      if (value !== null) update({ model: value });
                    }}
                  >
                    <SelectTrigger id="bot-model" aria-label="Model">
                      <SelectValue placeholder="Choose a model">
                        {models.find((model) => model.slug === draft.model)?.name ??
                          (draft.model || "Choose a model")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {!hasModelInList && draft.model ? (
                        <SelectItem value={draft.model}>{draft.model}</SelectItem>
                      ) : null}
                      {models.map((model) => (
                        <SelectItem key={model.slug} value={model.slug}>
                          {model.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <Input
                    id="bot-model"
                    placeholder={modelPlaceholderFor(selectedProvider, supportOptions)}
                    value={draft.model}
                    onChange={(event) => update({ model: event.target.value })}
                  />
                )}
              </FormField>
            </div>

            {support?.note ? (
              <Alert variant="info" size="compact">
                <InfoIcon />
                <AlertDescription>{support.note}</AlertDescription>
              </Alert>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField id="bot-deliver" label="Deliver" hint={deliverOption.hint}>
                <Select
                  value={draft.deliver}
                  onValueChange={(value) => {
                    if (value === "answer" || value === "branch" || value === "pr") {
                      update({ deliver: value });
                    }
                  }}
                >
                  <SelectTrigger id="bot-deliver" aria-label="Deliver">
                    <SelectValue>{deliverOption.label}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {DELIVER_OPTIONS.map((option) => {
                      const requiresWrite = option.value === "branch" || option.value === "pr";
                      const disabled = requiresWrite && !canWriteSourceControl;
                      return (
                        <SelectItem key={option.value} value={option.value} disabled={disabled}>
                          {disabled
                            ? `${option.label} (requires source-control write)`
                            : option.label}
                        </SelectItem>
                      );
                    })}
                  </SelectPopup>
                </Select>
              </FormField>

              <FormField
                id="bot-base"
                label="Base branch"
                hint="Worktrees branch from origin/<base>."
              >
                <Input
                  id="bot-base"
                  placeholder="main"
                  value={draft.base}
                  onChange={(event) => update({ base: event.target.value })}
                />
              </FormField>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                id="bot-machine"
                label="Machine"
                hint={
                  placement.machine === "auto"
                    ? "Invincible picks the machine that has the project and the most room."
                    : placement.machine === "here"
                      ? "Always this server."
                      : `Only ${machineChoice.label}: a run it can't take is refused, never sent elsewhere.`
                }
              >
                <Select
                  value={placement.machine}
                  onValueChange={(value) => {
                    if (typeof value === "string")
                      setPlacement({ machine: value, pushFromPin: false });
                  }}
                >
                  <SelectTrigger id="bot-machine" aria-label="Machine">
                    <SelectValue>{machineChoice.label}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {machineChoices.map((choice) => (
                      <SelectItem key={choice.value} value={choice.value}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </FormField>

              <FormField
                id="bot-runs-on"
                label="Platform"
                hint="The platform its runs need, such as macOS for an Apple build."
              >
                <Select
                  value={placement.runsOn}
                  onValueChange={(value) => {
                    if (value === "any" || value === "macos" || value === "linux") {
                      setPlacement({ runsOn: value });
                    }
                  }}
                >
                  <SelectTrigger id="bot-runs-on" aria-label="Platform">
                    <SelectValue>{RUNS_ON_LABELS[placement.runsOn]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {(["any", "macos", "linux"] as const).map((value) => (
                      <SelectItem key={value} value={value}>
                        {RUNS_ON_LABELS[value]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </FormField>
            </div>

            {draft.deliver === "pr" && machineChoice.linked ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
                <div className="min-w-0">
                  <Label htmlFor="bot-push-from">
                    Open pull requests from {machineChoice.label}
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Its branch is pushed and its pull request opened there, with that machine's
                    accounts.
                  </p>
                </div>
                <Switch
                  id="bot-push-from"
                  checked={placement.pushFromPin}
                  onCheckedChange={(checked) => setPlacement({ pushFromPin: Boolean(checked) })}
                />
              </div>
            ) : null}

            {placementNote ? (
              <Alert>
                <InfoIcon />
                <AlertDescription>{placementNote}</AlertDescription>
              </Alert>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                id="bot-task-usd"
                label="Per-task cap (USD)"
                hint={
                  support && !support.holdsCeiling
                    ? 'Fixed to "none" for this agent.'
                    : 'Default $1.00. Switch to "none" to run uncapped.'
                }
              >
                {support && !support.holdsCeiling ? (
                  <Input id="bot-task-usd" value="none" disabled />
                ) : (
                  <div className="flex items-center gap-2">
                    <Select
                      value={draft.taskUsdMode}
                      onValueChange={(value) => {
                        if (value === "capped" || value === "none") {
                          update({ taskUsdMode: value });
                        }
                      }}
                    >
                      <SelectTrigger aria-label="Per-task cap mode">
                        <SelectValue>
                          {draft.taskUsdMode === "capped" ? "Capped" : "None"}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="capped">Capped</SelectItem>
                        <SelectItem value="none">None</SelectItem>
                      </SelectPopup>
                    </Select>
                    {draft.taskUsdMode === "capped" ? (
                      <Input
                        id="bot-task-usd"
                        inputMode="decimal"
                        placeholder="1"
                        value={draft.taskUsd}
                        onChange={(event) => update({ taskUsd: event.target.value })}
                        aria-label="Per-task cap in USD"
                      />
                    ) : null}
                  </div>
                )}
              </FormField>

              <FormField id="bot-day-usd" label="Daily cap (USD)" hint="UTC day spend ceiling.">
                <Input
                  id="bot-day-usd"
                  inputMode="decimal"
                  placeholder="5"
                  value={draft.dayUsd}
                  onChange={(event) => update({ dayUsd: event.target.value })}
                />
              </FormField>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
              <div className="min-w-0">
                <Label htmlFor="bot-listen">Listen to room</Label>
                <p className="text-xs text-muted-foreground">
                  Respond to @all and plain room messages. Turn off for @name-only bots.
                </p>
              </div>
              <Switch
                id="bot-listen"
                checked={draft.listen}
                onCheckedChange={(checked) => update({ listen: Boolean(checked) })}
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
              <div className="min-w-0">
                <Label htmlFor="bot-notify">Push reports to phone</Label>
                <p className="text-xs text-muted-foreground">
                  Send a notification when this bot posts an answer (on servers set up for push).
                </p>
              </div>
              <Switch
                id="bot-notify"
                checked={draft.notify}
                onCheckedChange={(checked) => update({ notify: Boolean(checked) })}
              />
            </div>

            <FormField
              id="bot-instructions"
              label="Instructions"
              hint="Describe the bot's scope, boundaries, and what good work looks like."
            >
              <Textarea
                id="bot-instructions"
                rows={3}
                placeholder="Keep documentation accurate, concise, and verified against the source."
                value={draft.instructions}
                onChange={(event) => update({ instructions: event.target.value })}
              />
            </FormField>
          </form>
        </DialogPanel>
        {error ? (
          <div className="px-6 pb-3">
            <Alert variant="error" size="compact">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          </div>
        ) : null}
        {stale && onReload ? (
          <div className="flex justify-end px-6 pb-3">
            <Button type="button" variant="outline" size="sm" onClick={onReload}>
              Reload {existing ? `@${existing.name}` : "bot"}
            </Button>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="bot-record-form" disabled={saving}>
            {saving ? "Saving…" : existing ? "Save changes" : template ? "Save" : "Add bot"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
