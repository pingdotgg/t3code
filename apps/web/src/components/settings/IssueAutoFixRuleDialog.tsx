import { useAtomValue } from "@effect/atom-react";
import {
  changeAutoFixDefault,
  changeAutoFixFallback,
  type AutoFixLaunchOptions,
} from "@t3tools/client-runtime/issueAutoFix";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueAutoFixMatchesResult, IssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import {
  CopyCheckIcon,
  ListFilterIcon,
  MonitorIcon,
  LayersIcon,
  ScanSearchIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { useEnvironments } from "~/state/environments";
import { issueAutoFixCommands, providersIgnoringCheckedAtAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { TraitsPicker } from "../chat/TraitsPicker";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { FixThreadLink } from "./IssueAutoFixRunsList";
import {
  displayIssueKey,
  matchReason,
  ruleDraft,
  serializeRule,
  toggleDevice,
  type RuleDraft,
} from "./issueAutoFixSettings.logic";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

type Preview = typeof IssueAutoFixMatchesResult.Type;
type Project = { id: ProjectId; title: string };

function Group({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-muted-foreground">
        {icon}
        {title}
      </h3>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">
      {label}
      {children}
    </label>
  );
}

function NumericField({
  label,
  value,
  min,
  max,
  fraction,
  change,
}: {
  label: string;
  value: string;
  min: number;
  max: number;
  fraction?: boolean;
  change: (next: string) => void;
}) {
  const gt = useGT();
  const n = Number(value);
  const invalid = !value || !(n >= min && n <= max) || (!fraction && !Number.isInteger(n));
  return (
    <Field label={label}>
      <Input
        size="sm"
        type="number"
        min={min}
        max={max}
        step={fraction ? "any" : 1}
        value={value}
        aria-invalid={invalid}
        onValueChange={change}
      />
      {invalid && (
        <span className="text-destructive-foreground">{gt`Enter a value from ${{ min }} to ${{ max }}.`}</span>
      )}
    </Field>
  );
}

function OptionSwitch({
  label,
  checked,
  change,
  disabled,
}: {
  label: string;
  checked: boolean;
  change: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Label>
      <Switch size="sm" checked={checked} disabled={disabled} onCheckedChange={change} />
      {label}
    </Label>
  );
}

function Choice<T extends string>({
  label,
  value,
  choices,
  change,
  disabled,
}: {
  label: string;
  value: T;
  choices: readonly { value: T; label: string }[];
  change: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <Select
        items={choices}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) change(next);
        }}
      >
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {choices.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

type LaunchProps = {
  environmentId: EnvironmentId;
  options: AutoFixLaunchOptions;
  change: (patch: Partial<AutoFixLaunchOptions>) => void;
};

export function AutoFixModel({
  environmentId,
  projectId,
  options,
  change,
}: LaunchProps & { projectId: ProjectId }) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const { modelPolicy } = options;
  const { fallbackModelSelection: value, useProviderFallbackTiers } = modelPolicy;
  const instanceId = value?.instanceId ?? entries[0]?.instanceId;
  const entry = entries.find((item) => item.instanceId === instanceId);
  const update = (patch: Partial<typeof modelPolicy>) =>
    change({ modelPolicy: { ...modelPolicy, ...patch } });
  return (
    <>
      <OptionSwitch
        label={gt`Use Provider Fallback tiers`}
        checked={useProviderFallbackTiers}
        change={(next) => update({ useProviderFallbackTiers: next })}
      />
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {useProviderFallbackTiers ? gt`Preferred model` : gt`Provider and model`}
        {instanceId ? (
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={instanceId}
            model={value?.model ?? ""}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              instanceId,
              value?.model,
              { keepHiddenSelection: true },
            )}
            isComposerOwned={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            {...(!value && { triggerLabel: gt`Project default` })}
            onInstanceModelChange={(id, model) =>
              update({ fallbackModelSelection: createModelSelection(id, model) })
            }
          />
        ) : (
          gt`Project default`
        )}
        {entry && value && (
          <TraitsPicker
            provider={entry.driverKind}
            instanceId={value.instanceId}
            models={entry.models}
            model={value.model}
            modelOptions={value.options ?? []}
            size="xs"
            disabled={false}
            allowPromptInjectedEffort={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onModelOptionsChange={(traits) =>
              update({
                fallbackModelSelection: createModelSelection(value.instanceId, value.model, traits),
              })
            }
          />
        )}
        {value && (
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => update({ fallbackModelSelection: null })}
          >{gt`Reset`}</Button>
        )}
      </div>
      {useProviderFallbackTiers && (
        <p className="text-xs text-muted-foreground">{gt`Prefer this model when its tier has quota. Otherwise use the first eligible tier.`}</p>
      )}
    </>
  );
}

export function ExecutionOptions({
  workflow,
  change,
}: {
  workflow: RuleDraft["workflow"];
  change: (patch: Partial<RuleDraft["workflow"]>) => void;
}) {
  const gt = useGT();
  return (
    <div className="grid gap-2.5">
      <OptionSwitch
        label={gt`Goal mode (persistent)`}
        checked={workflow.goalMode}
        change={(goalMode) => change({ goalMode })}
      />
      <OptionSwitch
        label={gt`YOLO mode`}
        checked={workflow.yoloMode}
        change={(yoloMode) => change({ yoloMode })}
      />
      <p className="text-xs text-muted-foreground">{gt`YOLO skips manual device tests, commits and pushes, merges eligible PRs, closes the issue and removes the clean worktree.`}</p>
      <OptionSwitch
        label={gt`Settle thread when done`}
        checked={workflow.yoloMode || workflow.settleThreadOnDone}
        disabled={workflow.yoloMode}
        change={(settleThreadOnDone) => change({ settleThreadOnDone })}
      />
    </div>
  );
}

export function MatchPreview({
  preview,
  matcher,
  environmentId,
}: {
  preview: Preview;
  matcher: IssueAutoFixRule["matcher"];
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { matches, environmentAllowed } = preview;
  return (
    <div className="space-y-2 text-xs" role="status">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-medium">{gt`Open issues`}</h4>
        <span className="text-muted-foreground">{gt`${{ count: matches.filter((item) => item.matched).length }} of ${{ total: matches.length }} matched`}</span>
      </div>
      {!environmentAllowed && (
        <p className="text-warning-foreground">{gt`This host is excluded or waiting for a higher priority device.`}</p>
      )}
      <div className="max-h-64 divide-y divide-border/50 overflow-y-auto rounded-lg border bg-muted/20">
        {!matches.length && (
          <p className="p-3 text-muted-foreground">{gt`No open issues found.`}</p>
        )}
        {matches.map((item) => (
          <div
            key={JSON.stringify(item.issue)}
            className="flex flex-wrap items-center gap-1.5 px-2.5 py-2"
          >
            <bdi className="text-muted-foreground">{displayIssueKey(item.issue.key)}</bdi>
            <span className="min-w-28 flex-1 truncate" dir={textDirection(item.title)}>
              {item.title}
            </span>
            <Badge variant={item.matched ? "success" : "secondary"}>
              {resolve(matchReason(item, matcher))}
            </Badge>
            {item.cooldown && <Badge variant="warning">{gt`Cooldown`}</Badge>}
            {item.duplicateOfIssueKey && (
              <Badge variant="warning">{gt`Duplicate of ${{ issue: displayIssueKey(item.duplicateOfIssueKey) }}`}</Badge>
            )}
            {item.duplicateOfThreadId && (
              <FixThreadLink
                environmentId={environmentId}
                threadId={item.duplicateOfThreadId}
                duplicate
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function DeviceOptions({
  options,
  change,
  environmentId,
  legacy,
  quick,
}: LaunchProps & {
  legacy?: { ids: readonly string[]; change: (ids: string[]) => void };
  quick?: boolean;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const { defaultEnvironmentId: primary, fallbackEnvironmentIds: ids } = options;
  const devices = new Map<string, string>(
    environments
      .filter((item) => item.connection.phase === "connected")
      .map((item) => [item.environmentId, item.label]),
  );
  for (const id of [primary, ...ids, ...(legacy?.ids ?? [])])
    if (id && !devices.has(id)) devices.set(id, gt`${{ id }} (offline)`);
  const remaining = [...devices].filter(
    ([id]) => id !== (primary ?? environmentId) && !ids.includes(id),
  );
  const edit = (id: string, action: "toggle" | "up") =>
    change({ fallbackEnvironmentIds: changeAutoFixFallback(ids, id, action) });
  return (
    <div className="grid gap-2">
      <div className="grid grid-cols-2 gap-3">
        <Choice
          label={gt`Default device`}
          value={primary ?? ""}
          choices={[
            { value: "", label: gt`Current host` },
            ...[...devices].map(([value, label]) => ({ value, label })),
          ]}
          change={(id) => change(changeAutoFixDefault(options, id || null, environmentId))}
        />
        <Choice
          label={gt`Fallback devices`}
          value=""
          disabled={!remaining.length}
          choices={[
            {
              value: "",
              label: remaining.length
                ? gt`Add device`
                : ids.length
                  ? gt`${{ count: ids.length }} selected`
                  : gt`None available`,
            },
            ...remaining.map(([value, label]) => ({ value, label })),
          ]}
          change={(id) => {
            if (id) edit(id, "toggle");
          }}
        />
      </div>
      {ids.map((id, index) => (
        <div key={id} className="flex items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 truncate">
            {index + 1}. {devices.get(id)}
          </span>
          {index > 0 && (
            <Button
              variant="ghost-muted"
              size="xs"
              onClick={() => edit(id, "up")}
            >{gt`Move up`}</Button>
          )}
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => edit(id, "toggle")}
          >{gt`Remove`}</Button>
        </div>
      ))}
      {!quick && (
        <p className="text-xs text-muted-foreground">{gt`Save the same rule and device order on each linked host. Fallbacks run in order when earlier hosts are offline or busy.`}</p>
      )}
      {legacy && legacy.ids.length > 0 && !primary && !ids.length && (
        <div className="flex flex-wrap gap-3 text-xs">
          {gt`Allowed devices`}
          {[...devices].map(([id, name]) => (
            <Label key={id}>
              <Checkbox
                checked={legacy.ids.includes(id)}
                onCheckedChange={() => legacy.change(toggleDevice(legacy.ids, id))}
              />
              {name}
            </Label>
          ))}
        </div>
      )}
    </div>
  );
}

function WorkflowFields({
  workflow,
  change,
}: {
  workflow: RuleDraft["workflow"];
  change: (patch: Partial<RuleDraft["workflow"]>) => void;
}) {
  const gt = useGT();
  return (
    <Group title={gt`Branch, pull request and cleanup`} icon={<PullRequestGlyph.pullRequest />}>
      <div className="grid grid-cols-2 gap-3">
        <Field label={gt`Base branch`}>
          <Input
            size="sm"
            font="mono"
            value={workflow.baseBranch}
            onValueChange={(baseBranch) => change({ baseBranch })}
          />
        </Field>
        <Field label={gt`Branch prefix`}>
          <Input
            size="sm"
            font="mono"
            value={workflow.branchPrefix}
            onValueChange={(branchPrefix) => change({ branchPrefix })}
          />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <OptionSwitch
          label={gt`Open a pull request`}
          checked={workflow.openPr}
          change={(openPr) => change({ openPr })}
        />
        <OptionSwitch
          label={gt`Auto-Fix PR checks`}
          checked={workflow.enablePrAutoFixCi}
          disabled={!workflow.openPr}
          change={(enablePrAutoFixCi) => change({ enablePrAutoFixCi })}
        />
        <OptionSwitch
          label={gt`Auto-merge on CI pass`}
          checked={workflow.yoloMode || workflow.autoMergeOnCiPass}
          disabled={!workflow.openPr || workflow.yoloMode}
          change={(autoMergeOnCiPass) => change({ autoMergeOnCiPass })}
        />
        <Choice
          label={gt`Merge method`}
          value={workflow.mergeMethod}
          disabled={!workflow.openPr || (!workflow.autoMergeOnCiPass && !workflow.yoloMode)}
          choices={[
            { value: "squash", label: gt`Squash` },
            { value: "merge", label: gt`Merge` },
            { value: "rebase", label: gt`Rebase` },
          ]}
          change={(mergeMethod) => change({ mergeMethod })}
        />
      </div>
      <div className="grid gap-2.5">
        <OptionSwitch
          label={gt`Delete remote branch after merge`}
          checked={workflow.deleteBranchOnMerge}
          disabled={!workflow.openPr}
          change={(deleteBranchOnMerge) => change({ deleteBranchOnMerge })}
        />
        <OptionSwitch
          label={gt`Delete worktree after merge`}
          checked={workflow.yoloMode || workflow.deleteWorktreeOnMerge}
          disabled={!workflow.openPr || workflow.yoloMode}
          change={(deleteWorktreeOnMerge) => change({ deleteWorktreeOnMerge })}
        />
        <OptionSwitch
          label={gt`Close issue after merge`}
          checked={workflow.yoloMode || workflow.closeIssueOnMerge}
          disabled={!workflow.openPr || workflow.yoloMode}
          change={(closeIssueOnMerge) => change({ closeIssueOnMerge })}
        />
      </div>
      <Field label={gt`Extra instructions`}>
        <Textarea
          size="sm"
          rows={2}
          maxLength={16000}
          placeholder={gt`Optional guidance for the agent`}
          value={workflow.extraInstructions}
          onChange={(e) => change({ extraInstructions: e.target.value })}
        />
      </Field>
    </Group>
  );
}

export function IssueAutoFixRuleDialog({
  environmentId,
  projects,
  initialProjectId,
  rule,
  onClose,
  onSaved,
}: {
  environmentId: EnvironmentId;
  projects: readonly Project[];
  initialProjectId: ProjectId;
  rule?: IssueAutoFixRule;
  onClose: () => void;
  onSaved: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const save = useAtomCommand(issueAutoFixCommands.upsertRule);
  const test = useAtomCommand(issueAutoFixCommands.testMatch);
  const canTest = useAtomValue(issueAutoFixCommands.testMatch.permissionAtom(environmentId));
  const [draft, setDraft] = useState(() => ruleDraft(initialProjectId, rule));
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const { matcher, dedupe, modelPolicy, workflow } = draft;
  const form = serializeRule(draft);
  const change = (patch: Partial<RuleDraft>) => {
    setDraft({ ...draft, ...patch });
    setPreview(null);
    setError(null);
  };
  const changeMatcher = (patch: Partial<typeof matcher>) =>
    change({ matcher: { ...matcher, ...patch } });
  const changeDedupe = (patch: Partial<typeof dedupe>) =>
    change({ dedupe: { ...dedupe, ...patch } });
  const changeModel = (patch: Partial<typeof modelPolicy>) =>
    change({ modelPolicy: { ...modelPolicy, ...patch } });
  const submit = async (action: "test" | "save") => {
    if (busy) return;
    setBusy(action);
    setError(null);
    if (action === "test") {
      setPreview(null);
      const result = await test({ environmentId, input: form.preview });
      if (result._tag === "Success") setPreview(result.value);
      else setError(atomCommandFailureMessage(result, resolve));
    } else {
      const result = await save({ environmentId, input: form.input });
      if (result._tag === "Success") onSaved();
      else setError(atomCommandFailureMessage(result, resolve));
    }
    setBusy(null);
  };
  const invalidRegex = gt`Use a valid RE2 expression without nested repetitions, up to 512 characters.`;
  const selected = projects.some((project) => project.id === draft.projectId);
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && busy !== "save") onClose();
      }}
    >
      <DialogPopup className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>
            {rule ? gt`Edit Issue Auto-Fix rule` : gt`New Issue Auto-Fix rule`}
          </DialogTitle>
          <DialogDescription>{gt`Each matching open issue starts a fix thread in its own worktree.`}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <fieldset className="grid min-w-0 gap-6 md:grid-cols-2" disabled={!!busy}>
            <div className="min-w-0 space-y-5">
              <Group title={gt`Rule and target devices`} icon={<MonitorIcon />}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label={gt`Rule name`}>
                    <Input
                      size="sm"
                      maxLength={256}
                      value={draft.name}
                      onValueChange={(name) => change({ name })}
                      placeholder={gt`Bug reports`}
                    />
                  </Field>
                  <Choice
                    label={gt`Project`}
                    value={draft.projectId}
                    disabled={!!rule}
                    choices={projects.map((project) => ({
                      value: project.id,
                      label: project.title,
                    }))}
                    change={(projectId) => change({ projectId })}
                  />
                </div>
                <DeviceOptions
                  environmentId={environmentId}
                  options={draft}
                  change={change}
                  legacy={{
                    ids: draft.allowedEnvironmentIds,
                    change: (allowedEnvironmentIds) => change({ allowedEnvironmentIds }),
                  }}
                />
                <div className="grid grid-cols-3 gap-3">
                  <OptionSwitch
                    label={gt`Enabled`}
                    checked={draft.enabled}
                    change={(enabled) => change({ enabled })}
                  />
                  <NumericField
                    label={gt`Debounce (s)`}
                    min={5}
                    max={600}
                    value={draft.debounceSeconds}
                    change={(debounceSeconds) => change({ debounceSeconds })}
                  />
                  <NumericField
                    label={gt`Poll interval (s)`}
                    min={10}
                    max={3600}
                    value={draft.pollIntervalSeconds}
                    change={(pollIntervalSeconds) => change({ pollIntervalSeconds })}
                  />
                </div>
              </Group>
              <Group title={gt`Matching rules`} icon={<ListFilterIcon />}>
                {form.matchesAll && draft.enabled && (
                  <p className="text-xs text-warning-foreground">{gt`Without filters, this rule will match every open issue in the project.`}</p>
                )}
                <Field label={gt`Title prefixes (comma or newline separated)`}>
                  <Textarea
                    size="sm"
                    rows={1}
                    value={matcher.titlePrefixes}
                    placeholder={gt`[AUTO], [BUG], fix:`}
                    onChange={(e) => changeMatcher({ titlePrefixes: e.target.value })}
                  />
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <OptionSwitch
                    label={gt`Case-sensitive`}
                    checked={matcher.caseSensitive}
                    change={(caseSensitive) => changeMatcher({ caseSensitive })}
                  />
                  <OptionSwitch
                    label={gt`Exclude pull requests`}
                    checked={matcher.excludePullRequests}
                    change={(excludePullRequests) => changeMatcher({ excludePullRequests })}
                  />
                </div>
                <Field label={gt`Title regex`}>
                  <Input
                    size="sm"
                    font="mono"
                    value={matcher.titleRegex}
                    aria-invalid={form.invalidTitle}
                    onValueChange={(titleRegex) => changeMatcher({ titleRegex })}
                  />
                  {form.invalidTitle && (
                    <span className="text-destructive-foreground">{invalidRegex}</span>
                  )}
                </Field>
                <Field label={gt`Body regex`}>
                  <Input
                    size="sm"
                    font="mono"
                    value={matcher.bodyRegex}
                    aria-invalid={form.invalidBody}
                    onValueChange={(bodyRegex) => changeMatcher({ bodyRegex })}
                  />
                  {form.invalidBody && (
                    <span className="text-destructive-foreground">{invalidRegex}</span>
                  )}
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label={gt`Required labels`}>
                    <Input
                      size="sm"
                      value={matcher.requiredLabels}
                      onValueChange={(requiredLabels) => changeMatcher({ requiredLabels })}
                    />
                  </Field>
                  <Field label={gt`Excluded labels`}>
                    <Input
                      size="sm"
                      value={matcher.excludedLabels}
                      onValueChange={(excludedLabels) => changeMatcher({ excludedLabels })}
                    />
                  </Field>
                </div>
                <Field label={gt`Allowed authors`}>
                  <Input
                    size="sm"
                    placeholder={gt`Any author`}
                    value={matcher.authors}
                    onValueChange={(authors) => changeMatcher({ authors })}
                  />
                </Field>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canTest || !selected || !!busy || !form.validOptions}
                  onClick={() => void submit("test")}
                >
                  <ScanSearchIcon />
                  {busy === "test" ? gt`Testing…` : gt`Test matches`}
                </Button>
                {preview && (
                  <MatchPreview
                    preview={preview}
                    environmentId={environmentId}
                    matcher={form.preview.options.matcher}
                  />
                )}
              </Group>
            </div>
            <div className="min-w-0 space-y-5 md:border-s md:ps-6">
              <Group title={gt`Deduplication and concurrency`} icon={<CopyCheckIcon />}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <OptionSwitch
                    label={gt`Check open threads`}
                    checked={dedupe.checkOpenThreads}
                    change={(checkOpenThreads) => changeDedupe({ checkOpenThreads })}
                  />
                  <OptionSwitch
                    label={gt`Check open issues`}
                    checked={dedupe.checkOpenIssues}
                    change={(checkOpenIssues) => changeDedupe({ checkOpenIssues })}
                  />
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <NumericField
                    label={gt`Similarity threshold`}
                    min={0.3}
                    max={1}
                    fraction
                    value={dedupe.similarityThreshold}
                    change={(similarityThreshold) => changeDedupe({ similarityThreshold })}
                  />
                  <NumericField
                    label={gt`Cooldown (min)`}
                    min={0}
                    max={10080}
                    value={dedupe.cooldownMinutes}
                    change={(cooldownMinutes) => changeDedupe({ cooldownMinutes })}
                  />
                  <NumericField
                    label={gt`Max concurrent runs`}
                    min={1}
                    max={10}
                    value={dedupe.maxConcurrentRuns}
                    change={(maxConcurrentRuns) => changeDedupe({ maxConcurrentRuns })}
                  />
                </div>
                <OptionSwitch
                  label={gt`Comment on duplicate`}
                  checked={dedupe.commentOnDuplicate}
                  disabled={!dedupe.checkOpenIssues}
                  change={(commentOnDuplicate) => changeDedupe({ commentOnDuplicate })}
                />
              </Group>
              <Group title={gt`Model selection`} icon={<LayersIcon />}>
                <AutoFixModel
                  environmentId={environmentId}
                  projectId={draft.projectId}
                  options={draft}
                  change={change}
                />
                <ExecutionOptions
                  workflow={workflow}
                  change={(patch) => change({ workflow: { ...workflow, ...patch } })}
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Choice
                    label={gt`Runtime mode`}
                    disabled={workflow.yoloMode}
                    value={workflow.yoloMode ? "full-access" : modelPolicy.runtimeMode}
                    choices={[
                      { value: "approval-required", label: gt`Approval required` },
                      { value: "auto-accept-edits", label: gt`Auto-accept edits` },
                      { value: "auto", label: gt`Auto` },
                      { value: "full-access", label: gt`Full access` },
                    ]}
                    change={(runtimeMode) => changeModel({ runtimeMode })}
                  />
                  <Choice
                    label={gt`Interaction mode`}
                    disabled={workflow.yoloMode}
                    value={workflow.yoloMode ? "default" : modelPolicy.interactionMode}
                    choices={[
                      { value: "default", label: gt`Default` },
                      { value: "plan", label: gt`Plan` },
                    ]}
                    change={(interactionMode) => changeModel({ interactionMode })}
                  />
                </div>
              </Group>
              <WorkflowFields
                workflow={workflow}
                change={(patch) => change({ workflow: { ...workflow, ...patch } })}
              />
            </div>
          </fieldset>
        </DialogPanel>
        <DialogFooter>
          <div className="me-auto self-center text-xs text-destructive-foreground" role="alert">
            {error ??
              (!selected
                ? gt`Choose an available project.`
                : form.invalidBody || form.invalidTitle
                  ? gt`Check the highlighted regex fields.`
                  : !form.validOptions
                    ? gt`Check numeric ranges, filter lengths and branch names.`
                    : null)}
          </div>
          <Button
            variant="outline"
            disabled={busy === "save"}
            onClick={onClose}
          >{gt`Cancel`}</Button>
          <Button
            disabled={!!busy || !selected || !form.canSave}
            onClick={() => void submit("save")}
          >
            {busy === "save" ? gt`Saving…` : gt`Save rule`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
