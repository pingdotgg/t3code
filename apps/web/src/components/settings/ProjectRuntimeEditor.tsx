import type { ProjectRuntimeId } from "@t3tools/contracts";
import {
  projectRuntimeExecModes,
  type ProjectRuntimePlaceholder,
  projectRuntimeRoutes,
} from "@t3tools/shared/projectRuntimes";
import { PlusIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  newPanelActionDraft,
  newPanelDraft,
  newPathMapRowDraft,
  type ProjectRuntimeDraft,
  type ProjectRuntimeDraftIssues,
  type RuntimePanelActionDraft,
  type RuntimePanelDraft,
  type RuntimePathMapRowDraft,
} from "./ProjectRuntimesSettings.logic";

const GENERAL_PLACEHOLDERS = [
  "projectRoot",
  "cwd",
  "name",
  "hostPath",
  "runtimePath",
] as const satisfies ReadonlyArray<ProjectRuntimePlaceholder>;
const PANEL_PLACEHOLDERS = [
  "threadId",
  "runtimeId",
] as const satisfies ReadonlyArray<ProjectRuntimePlaceholder>;
const ACTION_PLACEHOLDERS = [
  "rowId",
  "rowLabel",
  "sectionId",
] as const satisfies ReadonlyArray<ProjectRuntimePlaceholder>;

const placeholderList = (names: ReadonlyArray<string>) =>
  names.map((name) => `{${name}}`).join(" ");

interface EditorContext {
  readonly idPrefix: string;
  readonly issues: ProjectRuntimeDraftIssues;
  readonly showIssues: boolean;
  readonly disabled: boolean;
}

function EditorSection({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-3 border-t border-border/50 px-3 pt-4 first:border-t-0 first:pt-0 sm:px-4">
      <div className="space-y-0.5">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Field({
  context,
  field,
  label,
  hint,
  children,
}: {
  readonly context: EditorContext;
  readonly field: string;
  readonly label: string;
  readonly hint?: ReactNode;
  readonly children: (props: {
    readonly id: string;
    readonly invalid: boolean;
    readonly describedBy: string | undefined;
  }) => ReactNode;
}) {
  const id = `${context.idPrefix}-${field}`;
  const error = context.showIssues ? context.issues[field] : undefined;
  const errorId = `${id}-error`;
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children({
        id,
        invalid: error !== undefined,
        describedBy: error === undefined ? undefined : errorId,
      })}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {error === undefined ? null : (
        <p id={errorId} role="alert" className="text-xs whitespace-pre-line text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function TextField({
  context,
  field,
  label,
  hint,
  value,
  onChange,
  placeholder,
  mono,
  rows,
}: {
  readonly context: EditorContext;
  readonly field: string;
  readonly label: string;
  readonly hint?: ReactNode;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly mono?: boolean;
  /** Renders a multi-line field, always monospace. */
  readonly rows?: number;
}) {
  return (
    <Field context={context} field={field} label={label} hint={hint}>
      {({ id, invalid, describedBy }) => {
        const shared = {
          id,
          value,
          disabled: context.disabled,
          spellCheck: false,
          ...(placeholder === undefined ? {} : { placeholder }),
          "aria-invalid": invalid,
          "aria-describedby": describedBy,
        };
        return rows === undefined ? (
          <div className={mono ? "font-mono" : undefined}>
            <Input {...shared} onChange={(event) => onChange(event.target.value)} />
          </div>
        ) : (
          <div className="font-mono">
            <Textarea {...shared} rows={rows} onChange={(event) => onChange(event.target.value)} />
          </div>
        );
      }}
    </Field>
  );
}

function ChoiceField<Value extends string>({
  context,
  field,
  label,
  hint,
  value,
  options,
  onChange,
}: {
  readonly context: EditorContext;
  readonly field: string;
  readonly label: string;
  readonly hint?: ReactNode;
  readonly value: Value;
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly onChange: (value: Value) => void;
}) {
  return (
    <Field context={context} field={field} label={label} hint={hint}>
      {({ id, invalid }) => (
        <Select
          value={value}
          disabled={context.disabled}
          onValueChange={(next) => {
            const match = options.find((option) => option.value === next);
            if (match) onChange(match.value);
          }}
        >
          <SelectTrigger id={id} size="sm" className="w-full max-w-64" aria-invalid={invalid}>
            <SelectValue>
              {(selected: string | null) =>
                options.find((option) => option.value === selected)?.label ?? ""
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
    </Field>
  );
}

function ListHeader({
  title,
  addLabel,
  onAdd,
  disabled,
}: {
  readonly title: string;
  readonly addLabel: string;
  readonly onAdd: () => void;
  readonly disabled: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs font-medium text-foreground">{title}</span>
      <Button size="xs" variant="ghost-muted" onClick={onAdd} disabled={disabled}>
        <PlusIcon className="size-3" aria-hidden />
        {addLabel}
      </Button>
    </div>
  );
}

export function ProjectRuntimeEditor({
  runtimeId,
  draft,
  onDraftChange,
  issues,
  showIssues,
  readOnly,
  dirty,
  saving,
  saveError,
  onSave,
  onDiscard,
  onRemove,
  test,
}: {
  readonly runtimeId: ProjectRuntimeId;
  readonly draft: ProjectRuntimeDraft;
  readonly onDraftChange: (next: ProjectRuntimeDraft) => void;
  readonly issues: ProjectRuntimeDraftIssues;
  readonly showIssues: boolean;
  readonly readOnly: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onRemove: () => void;
  readonly test: ReactNode;
}) {
  const gt = useGT();
  const context: EditorContext = {
    idPrefix: `runtime-${runtimeId}`,
    issues,
    showIssues,
    disabled: readOnly || saving,
  };
  const set = (patch: Partial<ProjectRuntimeDraft>) => onDraftChange({ ...draft, ...patch });
  const routeDefaults = projectRuntimeRoutes({});
  const execDefaults = projectRuntimeExecModes({ exec: { args: ["x"] } });
  const defaultSwitch = (value: boolean) => (value ? gt`On` : gt`Off`);
  const insideLabel = gt`Set by T3 inside the runtime`;
  const argumentsLabel = gt`Set by the run arguments`;
  const flagLabel = gt`Passed with a flag`;
  const passthroughLabel = gt`Passed through from this machine`;
  const defaultLabel = (value: string) => gt`Default (${{ value }})`;

  const setPanel = (index: number, patch: Partial<RuntimePanelDraft>) =>
    set({
      panels: draft.panels.map((panel, i) => (i === index ? { ...panel, ...patch } : panel)),
    });
  const setAction = (
    panelIndex: number,
    actionIndex: number,
    patch: Partial<RuntimePanelActionDraft>,
  ) =>
    setPanel(panelIndex, {
      actions: (draft.panels[panelIndex]?.actions ?? []).map((action, i) =>
        i === actionIndex ? { ...action, ...patch } : action,
      ),
    });
  const setPathRow = (index: number, patch: Partial<RuntimePathMapRowDraft>) =>
    set({
      pathMap: (draft.pathMap ?? []).map((row, i) => (i === index ? { ...row, ...patch } : row)),
    });
  const runInOptions = [
    { value: "runtime", label: gt({ context: "runs inside the runtime" })`Runtime` },
    { value: "host", label: gt({ context: "runs on this machine" })`Host` },
  ] as const;

  return (
    <div className="space-y-6 py-4">
      <div className="flex flex-wrap items-start justify-between gap-2 px-3 sm:px-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-foreground">
            {draft.displayName || runtimeId}
          </h2>
          <p className="font-mono text-xs text-muted-foreground">{runtimeId}</p>
        </div>
        {readOnly ? null : (
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={onRemove} disabled={saving}>
              <T>Remove</T>
            </Button>
            <Button size="xs" variant="ghost" onClick={onDiscard} disabled={!dirty || saving}>
              <T>Discard</T>
            </Button>
            <Button size="xs" onClick={onSave} disabled={!dirty || saving}>
              {saving ? <Spinner className="size-3" /> : null}
              <T>Save</T>
            </Button>
          </div>
        )}
      </div>

      {saveError === null ? null : (
        <p role="alert" className="px-3 text-sm whitespace-pre-line text-destructive sm:px-4">
          {saveError}
        </p>
      )}
      {showIssues && issues.form !== undefined ? (
        <p role="alert" className="px-3 text-sm whitespace-pre-line text-destructive sm:px-4">
          {issues.form}
        </p>
      ) : null}

      {test}

      <EditorSection title={gt`General`}>
        <TextField
          context={context}
          field="displayName"
          label={gt`Name`}
          value={draft.displayName}
          onChange={(displayName) => set({ displayName })}
        />
        <TextField
          context={context}
          field="detectPaths"
          label={gt`Detect paths`}
          hint={gt`Auto picks the first runtime with a path that exists. Relative paths are inside the project; ~ is your home.`}
          value={draft.detectPaths}
          rows={2}
          onChange={(detectPaths) => set({ detectPaths })}
        />
      </EditorSection>

      <EditorSection
        title={gt`Commands`}
        description={gt`One argument per line. Lines are never split on spaces. Placeholders: ${{ list: placeholderList(GENERAL_PLACEHOLDERS) }}`}
      >
        <TextField
          context={context}
          field="status.args"
          rows={3}
          label={gt`Status arguments`}
          value={draft.statusArgs}
          onChange={(statusArgs) => set({ statusArgs })}
        />
        <TextField
          context={context}
          field="status.runningPattern"
          label={gt`Running pattern`}
          hint={gt`A regular expression. The runtime counts as running when it matches the status output.`}
          value={draft.statusRunningPattern}
          mono
          onChange={(statusRunningPattern) => set({ statusRunningPattern })}
        />
        <TextField
          context={context}
          field="status.timeoutSeconds"
          label={gt`Status timeout (seconds)`}
          value={draft.statusTimeoutSeconds}
          onChange={(statusTimeoutSeconds) => set({ statusTimeoutSeconds })}
        />
        <TextField
          context={context}
          field="start.args"
          rows={3}
          label={gt`Start arguments`}
          value={draft.startArgs}
          onChange={(startArgs) => set({ startArgs })}
        />
        <TextField
          context={context}
          field="start.timeoutSeconds"
          label={gt`Start timeout (seconds)`}
          value={draft.startTimeoutSeconds}
          onChange={(startTimeoutSeconds) => set({ startTimeoutSeconds })}
        />
        <TextField
          context={context}
          field="stop.args"
          rows={3}
          label={gt`Stop arguments`}
          hint={gt`Leave empty to hide Stop.`}
          value={draft.stopArgs}
          onChange={(stopArgs) => set({ stopArgs })}
        />
        <TextField
          context={context}
          field="stop.timeoutSeconds"
          label={gt`Stop timeout (seconds)`}
          value={draft.stopTimeoutSeconds}
          onChange={(stopTimeoutSeconds) => set({ stopTimeoutSeconds })}
        />
        <TextField
          context={context}
          field="exec.args"
          rows={3}
          label={gt`Run arguments`}
          hint={gt`T3 appends the command to run after these.`}
          value={draft.execArgs}
          onChange={(execArgs) => set({ execArgs })}
        />
        <TextField
          context={context}
          field="exec.ttyArgs"
          rows={3}
          label={gt`Terminal arguments`}
          hint={gt`Used for terminals. Leave empty to use the run arguments.`}
          value={draft.execTtyArgs}
          onChange={(execTtyArgs) => set({ execTtyArgs })}
        />
        <ChoiceField
          context={context}
          field="exec.cwd"
          label={gt`Working directory`}
          value={draft.execCwd}
          options={[
            {
              value: "",
              label: defaultLabel(execDefaults.cwd === "inner" ? insideLabel : argumentsLabel),
            },
            { value: "inner", label: insideLabel },
            { value: "args", label: argumentsLabel },
          ]}
          onChange={(execCwd) => set({ execCwd })}
        />
        <ChoiceField
          context={context}
          field="exec.env"
          label={gt`Environment variables`}
          value={draft.execEnv}
          options={[
            {
              value: "",
              label: defaultLabel(execDefaults.env === "inner" ? insideLabel : flagLabel),
            },
            { value: "inner", label: insideLabel },
            { value: "flag", label: flagLabel },
          ]}
          onChange={(execEnv) => set({ execEnv })}
        />
        {draft.execEnv === "flag" ? (
          <TextField
            context={context}
            field="exec.envFlag"
            label={gt`Environment flag`}
            hint={gt`The flag that precedes each variable name, such as -e. The command reads the value from its own environment.`}
            value={draft.execEnvFlag}
            mono
            onChange={(execEnvFlag) => set({ execEnvFlag })}
          />
        ) : null}
        <TextField
          context={context}
          field="exec.failureExitCode"
          label={gt`Runtime failure exit code`}
          hint={gt`An exit code from 0 to 255 that means the runtime itself failed, not the command.`}
          value={draft.execFailureExitCode}
          onChange={(execFailureExitCode) => set({ execFailureExitCode })}
        />
      </EditorSection>

      <EditorSection title={gt`Connection`}>
        <TextField
          context={context}
          field="hostAddress"
          label={gt`Host address`}
          hint={gt`How the runtime reaches this machine.`}
          value={draft.hostAddress}
          onChange={(hostAddress) => set({ hostAddress })}
        />
        <div className="grid gap-1.5">
          <ListHeader
            title={gt`Path map`}
            addLabel={gt`Add path`}
            disabled={context.disabled}
            onAdd={() => set({ pathMap: [...(draft.pathMap ?? []), newPathMapRowDraft()] })}
          />
          {(draft.pathMap ?? []).map((row, index) => (
            <div key={row.key} className="flex items-center gap-2">
              <div className="min-w-0 flex-1 font-mono">
                <Input
                  aria-label={gt`Host path`}
                  placeholder={gt`Host path`}
                  value={row.hostPath}
                  disabled={context.disabled}
                  spellCheck={false}
                  onChange={(event) => setPathRow(index, { hostPath: event.target.value })}
                />
              </div>
              <span className="text-muted-foreground" aria-hidden>
                ↔
              </span>
              <div className="min-w-0 flex-1 font-mono">
                <Input
                  aria-label={gt`Runtime path`}
                  placeholder={gt`Runtime path`}
                  value={row.runtimePath}
                  disabled={context.disabled}
                  spellCheck={false}
                  onChange={(event) => setPathRow(index, { runtimePath: event.target.value })}
                />
              </div>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Remove path`}
                disabled={context.disabled}
                onClick={() =>
                  set({ pathMap: (draft.pathMap ?? []).filter((_, i) => i !== index) })
                }
              >
                <XIcon />
              </Button>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">
            <T>Leave empty when paths are the same inside the runtime.</T>
          </p>
          {showIssues && issues.pathMap !== undefined ? (
            <p role="alert" className="text-xs whitespace-pre-line text-destructive">
              {issues.pathMap}
            </p>
          ) : null}
        </div>
      </EditorSection>

      <EditorSection title={gt`Routes`}>
        <ChoiceField
          context={context}
          field="routesAgents"
          label={gt`Agents`}
          value={draft.routesAgents}
          options={[
            { value: "", label: defaultLabel(defaultSwitch(routeDefaults.agents)) },
            { value: "on", label: gt`On` },
            { value: "off", label: gt`Off` },
          ]}
          onChange={(routesAgents) => set({ routesAgents })}
        />
        <ChoiceField
          context={context}
          field="routesTerminal"
          label={gt`Terminal`}
          value={draft.routesTerminal}
          options={[
            { value: "", label: defaultLabel(defaultSwitch(routeDefaults.terminal)) },
            { value: "on", label: gt`On` },
            { value: "off", label: gt`Off` },
          ]}
          onChange={(routesTerminal) => set({ routesTerminal })}
        />
        <ChoiceField
          context={context}
          field="routesGit"
          label={gt`Git`}
          value={draft.routesGit}
          options={[
            { value: "", label: defaultLabel(gitLabel(routeDefaults.git, gt)) },
            { value: "all", label: gitLabel("all", gt) },
            { value: "hooks", label: gitLabel("hooks", gt) },
            { value: "none", label: gitLabel("none", gt) },
          ]}
          onChange={(routesGit) => set({ routesGit })}
        />
        <ChoiceField
          context={context}
          field="routesGitWhenStopped"
          label={gt`Git when stopped`}
          value={draft.routesGitWhenStopped}
          options={[
            {
              value: "",
              label: defaultLabel(gitWhenStoppedLabel(routeDefaults.gitWhenStopped, gt)),
            },
            { value: "start", label: gitWhenStoppedLabel("start", gt) },
            { value: "host", label: gitWhenStoppedLabel("host", gt) },
            { value: "fail", label: gitWhenStoppedLabel("fail", gt) },
          ]}
          onChange={(routesGitWhenStopped) => set({ routesGitWhenStopped })}
        />
      </EditorSection>

      <EditorSection title={gt`Provider binaries`}>
        <TextField
          context={context}
          field="providerBinaries"
          label={gt`Commands inside the runtime`}
          hint={gt`One driver=command per line, such as claudeAgent=claude.`}
          value={draft.providerBinaries ?? ""}
          rows={2}
          onChange={(providerBinaries) => set({ providerBinaries })}
        />
      </EditorSection>

      <EditorSection title={gt`Environment`}>
        <TextField
          context={context}
          field="env"
          label={gt`Variables`}
          hint={gt`One KEY=VALUE per line. Saved values show as •••••• and are never returned to the app. For secrets, use ${{ label: passthroughLabel }} instead.`}
          value={draft.env ?? ""}
          rows={2}
          onChange={(env) => set({ env })}
        />
        <TextField
          context={context}
          field="envPassthrough"
          label={passthroughLabel}
          hint={gt`One variable name per line.`}
          value={draft.envPassthrough ?? ""}
          rows={2}
          onChange={(envPassthrough) => set({ envPassthrough })}
        />
      </EditorSection>

      <EditorSection
        title={gt`Panels`}
        description={gt`Extra sections in a thread's Runtime tab. Panel placeholders: ${{ panel: placeholderList(PANEL_PLACEHOLDERS) }} Action placeholders: ${{ action: placeholderList(ACTION_PLACEHOLDERS) }}`}
      >
        {draft.panels.map((panel, panelIndex) => {
          const prefix = `panels.${panelIndex}`;
          return (
            <div key={panel.key} className="space-y-3 rounded-lg border border-border/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {panel.title || panel.id || gt`New panel`}
                </span>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={context.disabled}
                  onClick={() => set({ panels: draft.panels.filter((_, i) => i !== panelIndex) })}
                >
                  <T>Remove panel</T>
                </Button>
              </div>
              <TextField
                context={context}
                field={`${prefix}.id`}
                label={gt`Panel id`}
                value={panel.id}
                mono
                onChange={(id) => setPanel(panelIndex, { id })}
              />
              <TextField
                context={context}
                field={`${prefix}.title`}
                label={gt`Title`}
                value={panel.title}
                onChange={(title) => setPanel(panelIndex, { title })}
              />
              <TextField
                context={context}
                field={`${prefix}.args`}
                rows={3}
                label={gt`Arguments`}
                value={panel.args}
                onChange={(args) => setPanel(panelIndex, { args })}
              />
              <ChoiceField
                context={context}
                field={`${prefix}.runIn`}
                label={gt({ context: "where a command runs" })`Run in`}
                value={panel.runIn}
                options={runInOptions}
                onChange={(runIn) => setPanel(panelIndex, { runIn })}
              />
              <TextField
                context={context}
                field={`${prefix}.refreshSeconds`}
                label={gt`Refresh (seconds)`}
                value={panel.refreshSeconds}
                onChange={(refreshSeconds) => setPanel(panelIndex, { refreshSeconds })}
              />
              <div className="flex items-center gap-2">
                <Switch
                  id={`${context.idPrefix}-${prefix}-show-in-thread-details`}
                  size="sm"
                  checked={panel.showInThreadDetails}
                  disabled={context.disabled}
                  onCheckedChange={(showInThreadDetails) =>
                    setPanel(panelIndex, { showInThreadDetails })
                  }
                />
                <Label htmlFor={`${context.idPrefix}-${prefix}-show-in-thread-details`}>
                  <T>Show running and queued counts in thread details</T>
                </Label>
              </div>
              <div className="space-y-3">
                <ListHeader
                  title={gt`Actions`}
                  addLabel={gt`Add action`}
                  disabled={context.disabled}
                  onAdd={() =>
                    setPanel(panelIndex, {
                      actions: [...panel.actions, newPanelActionDraft()],
                    })
                  }
                />
                {panel.actions.map((action, actionIndex) => {
                  const actionPrefix = `${prefix}.actions.${actionIndex}`;
                  return (
                    <div
                      key={action.key}
                      className="space-y-3 border-t border-border/50 pt-3 first:border-t-0 first:pt-0"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          {action.label || action.id || gt`New action`}
                        </span>
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={context.disabled}
                          onClick={() =>
                            setPanel(panelIndex, {
                              actions: panel.actions.filter((_, i) => i !== actionIndex),
                            })
                          }
                        >
                          <T>Remove action</T>
                        </Button>
                      </div>
                      <TextField
                        context={context}
                        field={`${actionPrefix}.id`}
                        label={gt`Action id`}
                        value={action.id}
                        mono
                        onChange={(id) => setAction(panelIndex, actionIndex, { id })}
                      />
                      <TextField
                        context={context}
                        field={`${actionPrefix}.label`}
                        label={gt`Label`}
                        value={action.label}
                        onChange={(label) => setAction(panelIndex, actionIndex, { label })}
                      />
                      <TextField
                        context={context}
                        field={`${actionPrefix}.args`}
                        rows={3}
                        label={gt`Arguments`}
                        value={action.args}
                        onChange={(args) => setAction(panelIndex, actionIndex, { args })}
                      />
                      <ChoiceField
                        context={context}
                        field={`${actionPrefix}.runIn`}
                        label={gt({ context: "where a command runs" })`Run in`}
                        value={action.runIn}
                        options={runInOptions}
                        onChange={(runIn) => setAction(panelIndex, actionIndex, { runIn })}
                      />
                      <TextField
                        context={context}
                        field={`${actionPrefix}.confirm`}
                        label={gt`Confirm text`}
                        hint={gt`Defaults to a prompt built from the label.`}
                        value={action.confirm}
                        onChange={(confirm) => setAction(panelIndex, actionIndex, { confirm })}
                      />
                      <div className="flex items-center gap-2">
                        <Switch
                          id={`${context.idPrefix}-${actionPrefix}-destructive`}
                          size="sm"
                          checked={action.destructive}
                          disabled={context.disabled}
                          onCheckedChange={(destructive) =>
                            setAction(panelIndex, actionIndex, { destructive })
                          }
                        />
                        <Label htmlFor={`${context.idPrefix}-${actionPrefix}-destructive`}>
                          <T>Destructive</T>
                        </Label>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
        <Button
          size="xs"
          variant="outline"
          disabled={context.disabled}
          onClick={() => set({ panels: [...draft.panels, newPanelDraft()] })}
        >
          <PlusIcon className="size-3" aria-hidden />
          <T>Add panel</T>
        </Button>
      </EditorSection>
    </div>
  );
}

type Translate = ReturnType<typeof useGT>;

function gitLabel(value: "all" | "hooks" | "none", gt: Translate) {
  return value === "all" ? gt`All` : value === "hooks" ? gt`Hooks only` : gt`None`;
}

function gitWhenStoppedLabel(value: "start" | "host" | "fail", gt: Translate) {
  return value === "start" ? gt`Start the runtime` : value === "host" ? gt`Use the host` : gt`Fail`;
}
