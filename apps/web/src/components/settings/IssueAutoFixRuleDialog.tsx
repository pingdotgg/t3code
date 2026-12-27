import { useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueAutoFixMatchesResult, IssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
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
          if (next) change(next);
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

function FallbackModel({
  environmentId,
  projectId,
  value,
  change,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  value: ModelSelection | null;
  change: (value: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const instanceId = value?.instanceId ?? entries[0]?.instanceId;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {gt`Fallback model`}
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
          onInstanceModelChange={(id, model) => change(createModelSelection(id, model))}
        />
      ) : (
        gt`Project default`
      )}
      {value && (
        <Button variant="ghost-muted" size="xs" onClick={() => change(null)}>{gt`Reset`}</Button>
      )}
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
        <p className="text-warning-foreground">{gt`This environment is outside the selected devices. The rule cannot run here.`}</p>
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

function DeviceOptions({
  ids,
  change,
  environmentId,
}: {
  ids: readonly string[];
  change: (ids: string[]) => void;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const devices = new Map<string, string>(
    environments
      .filter((item) => item.connection.phase === "connected")
      .map((item) => [item.environmentId, item.label]),
  );
  for (const id of ids) if (!devices.has(id)) devices.set(id, gt`${{ id }} (offline)`);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {[...devices].map(([id, name]) => (
          <Label key={id}>
            <Checkbox
              checked={ids.includes(id)}
              onCheckedChange={() => change(toggleDevice(ids, id))}
            />
            <bdi className="wrap-anywhere">{name}</bdi>
          </Label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        {!ids.length
          ? gt`Leave all devices unchecked to run only on this device.`
          : ids.includes(environmentId)
            ? gt`Only selected devices can run this rule. Save it on each device separately.`
            : gt`This device is excluded. The rule won’t run here.`}
      </p>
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
          checked={workflow.autoMergeOnCiPass}
          disabled={!workflow.openPr}
          change={(autoMergeOnCiPass) => change({ autoMergeOnCiPass })}
        />
        <Choice
          label={gt`Merge method`}
          value={workflow.mergeMethod}
          disabled={!workflow.openPr || !workflow.autoMergeOnCiPass}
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
          checked={workflow.deleteWorktreeOnMerge}
          disabled={!workflow.openPr}
          change={(deleteWorktreeOnMerge) => change({ deleteWorktreeOnMerge })}
        />
        <OptionSwitch
          label={gt`Close issue after merge`}
          checked={workflow.closeIssueOnMerge}
          disabled={!workflow.openPr}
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
                  ids={draft.allowedEnvironmentIds}
                  change={(allowedEnvironmentIds) => change({ allowedEnvironmentIds })}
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
                <OptionSwitch
                  label={gt`Use Provider Fallback tiers`}
                  checked={modelPolicy.useProviderFallbackTiers}
                  change={(useProviderFallbackTiers) => changeModel({ useProviderFallbackTiers })}
                />
                <p className="text-xs text-muted-foreground">{gt`Use the first model with available quota in Settings → Providers → Provider fallback.`}</p>
                <FallbackModel
                  environmentId={environmentId}
                  projectId={draft.projectId}
                  value={modelPolicy.fallbackModelSelection}
                  change={(fallbackModelSelection) => changeModel({ fallbackModelSelection })}
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Choice
                    label={gt`Runtime mode`}
                    value={modelPolicy.runtimeMode}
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
                    value={modelPolicy.interactionMode}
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
