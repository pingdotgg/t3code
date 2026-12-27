import {
  draftProblem,
  draftProblemCopy,
  draftMcpScope,
  type McpProfileScope,
  initialDraft,
  keepsSavedValue,
  newVariableDraft,
  saveServerDraft,
  siblingServers,
  STARTUP_HINT,
  STARTUP_LABEL,
  takenServerNames,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpServerFormMode,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import { canSetMcpStartup } from "@t3tools/client-runtime/tools-settings";
import type { AgentMcpServer, McpServerConfig } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProfiles } from "../sidebar/ProfileSwitcher";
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
import { Switch } from "../ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import { ArgumentRows } from "./ArgumentRows";

/** Adding, editing and importing an environment's MCP servers. */
export function useMcpServerDialog(options: {
  readonly environmentId: EnvironmentId;
  /** After a server is added, by hand or from an agent's config. */
  readonly onAdded?: (name: string, config: McpServerConfig) => void;
}) {
  const [session, setSession] = useState<{
    readonly mode: McpServerFormMode;
    readonly id: number;
  } | null>(null);
  // Never reset, so a save that finishes late can't match a dialog opened after it.
  const sessions = useRef(0);
  const open = (mode: McpServerFormMode) => setSession({ mode, id: ++sessions.current });
  const dialog = (
    <Dialog
      open={session !== null}
      onOpenChange={(next) => {
        if (!next) setSession(null);
      }}
    >
      <DialogPopup className="max-w-xl">
        {session === null ? null : (
          <McpServerForm
            key={session.id}
            mode={session.mode}
            environmentId={options.environmentId}
            {...(options.onAdded === undefined ? {} : { onAdded: options.onAdded })}
            // A save that finishes after this dialog was replaced leaves the new one open.
            onClose={() => setSession((current) => (current?.id === session.id ? null : current))}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
  return {
    add: () => open({ kind: "add" }),
    edit: (name: string, config: McpServerConfig, projectId?: ProjectId) =>
      open({ kind: "edit", name, config, projectId }),
    importServer: (server: AgentMcpServer, name: string) => open({ kind: "import", name, server }),
    dialog,
  };
}

function McpServerForm({
  mode,
  environmentId,
  onAdded,
  onClose,
}: {
  readonly mode: McpServerFormMode;
  readonly environmentId: EnvironmentId;
  readonly onAdded?: (name: string, config: McpServerConfig) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const { active, profiles, query } = useProfiles(environmentId);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.mcpProfileScopes === true,
  );
  const canMutate = useAtomValue(serverEnvironment.mutateProfile.permissionAtom(environmentId));
  const [selection, setSelection] = useState<McpProfileScope>();
  const [enabled, setEnabled] = useState(mode.kind === "edit" && mode.config.enabled);
  const { scope, changed } = draftMcpScope(mode, settings, active?.id, selection);
  const ready = supported && canMutate && settings !== null && !!active && !query.error;
  const valid =
    ready &&
    (typeof scope === "string" ||
      (scope.length > 0 && scope.every((id) => profiles.some((profile) => profile.id === id))));
  const names = new Set(Object.keys(siblingServers(settings, mode)));
  const [draft, setDraft] = useState(() => initialDraft(mode, settings));
  const canSetStartup = canSetMcpStartup(useManagedPolicy(environmentId));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const taken = takenServerNames(mode, names, settings?.projectSettingsOverrides);
  // Another client or an agent can remove the server while this is open, and saving would add it
  // back. Once gone it stays gone, so a replacement with the same name is never overwritten.
  const [removed, setRemoved] = useState(false);
  if (!removed && mode.kind === "edit" && !names.has(mode.name)) setRemoved(true);
  const problem = attempted ? draftProblem(draft, taken) : undefined;

  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) =>
    update({
      variables: draft.variables.map((variable) =>
        variable.id === id ? { ...variable, ...patch } : variable,
      ),
    });

  const submit = async () => {
    setAttempted(true);
    if (!valid || saving || removed || draftProblem(draft, taken) !== undefined) return;
    setSaving(true);
    setFailure(null);
    const reviewed = mode.kind === "edit" ? { ...mode, config: { ...mode.config, enabled } } : mode;
    const { name, config, result } = await saveServerDraft(reviewed, draft, {
      signOut: (input) => signOut({ environmentId, input }),
      save: (patch) =>
        save({
          environmentId,
          input: {
            patch: changed ? { ...patch, mcpProfileScopes: { [draft.name.trim()]: scope } } : patch,
          },
        }),
      hasServer: (server) =>
        Object.hasOwn(
          siblingServers(
            appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
            mode,
          ),
          server,
        ),
      canSetStartup,
    });
    setSaving(false);
    if (result === null) {
      setRemoved(true);
      return;
    }
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onClose();
    if (mode.kind !== "edit" && config.enabled && scope !== "disabled") onAdded?.(name, config);
    toastManager.add({
      type: "success",
      title: mode.kind === "edit" ? gt`Saved ${{ server: name }}` : gt`Added ${{ server: name }}`,
    });
  };

  const http = draft.kind === "http";
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {mode.kind === "add"
            ? gt`Add an MCP server`
            : mode.kind === "edit"
              ? gt`Edit ${{ server: mode.name }}`
              : gt`Add ${{ server: mode.name }} to T3 Code`}
        </DialogTitle>
        <DialogDescription>
          <T>
            Access applies to all registrations with this name. Provider settings and terminals can
            still access tools independently.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field label={<T>Name</T>} problem={problem?.field === "name" ? problem : undefined}>
            <Input
              value={draft.name}
              disabled={mode.kind === "edit"}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={problem?.field === "name"}
              onChange={(event) => update({ name: event.target.value })}
            />
          </Field>
          {mode.kind === "edit" && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={enabled}
                disabled={saving || !ready}
                onCheckedChange={(checked) => setEnabled(Boolean(checked))}
              />
              <T>Enable this registration</T>
            </label>
          )}
          <fieldset disabled={saving || !ready} className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">
              <T>Profile access</T>
            </legend>
            <ToggleGroup
              aria-label={gt`Profile access`}
              value={[typeof scope === "string" ? scope : "selected"]}
              onValueChange={([value]) => {
                if (value === "global" || value === "disabled") setSelection(value);
                else if (value === "selected" && active) setSelection([active.id]);
              }}
            >
              <ToggleGroupItem value="selected">
                <T>Selected profiles</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="global">
                <T>All profiles</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="disabled">
                <T>Disabled</T>
              </ToggleGroupItem>
            </ToggleGroup>
            {typeof scope !== "string" && (
              <div className="grid gap-2 sm:grid-cols-2">
                {profiles.map((profile) => (
                  <label key={profile.id} className="flex min-w-0 items-center gap-2 text-sm">
                    <Checkbox
                      checked={scope.includes(profile.id)}
                      disabled={profile.archived && !scope.includes(profile.id)}
                      onCheckedChange={(checked) =>
                        setSelection(
                          checked
                            ? [...scope, profile.id]
                            : scope.filter((id) => id !== profile.id),
                        )
                      }
                    />
                    <span className="truncate" dir="auto">
                      {profile.icon} {profile.name}
                    </span>
                  </label>
                ))}
              </div>
            )}
            {!ready ? (
              <p role="alert">
                {query.error ?? gt`Profile access is unavailable on this connection.`}
              </p>
            ) : !valid ? (
              <p role="alert">
                <T>Select at least one available profile or disable access.</T>
              </p>
            ) : scope === "global" || (typeof scope !== "string" && scope.length > 1) ? (
              <p className="text-xs text-muted-foreground">
                <T>These profiles share the same server credentials.</T>
              </p>
            ) : null}
          </fieldset>
          {mode.kind === "add" ? (
            <ToggleGroup
              aria-label={gt`How T3 Code reaches it`}
              value={[draft.kind]}
              onValueChange={(values) => {
                const kind = values[0];
                if (kind === "stdio" || kind === "http") update({ kind });
              }}
            >
              <ToggleGroupItem value="stdio">
                <T>Command</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="http">
                <T>URL</T>
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          {http ? (
            <Field label={<T>URL</T>} problem={problem?.field === "url" ? problem : undefined}>
              <Input
                value={draft.url}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://"
                aria-invalid={problem?.field === "url"}
                onChange={(event) => update({ url: event.target.value })}
              />
            </Field>
          ) : (
            <>
              <Field
                label={<T>Command</T>}
                problem={problem?.field === "command" ? problem : undefined}
              >
                <Input
                  dir="ltr"
                  value={draft.command}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="npx"
                  aria-invalid={problem?.field === "command"}
                  onChange={(event) => update({ command: event.target.value })}
                />
              </Field>
              <ArgumentRows rows={draft.args} onChange={(args) => update({ args })}>
                {({ title, description, addButton, list }) => (
                  <div className="grid gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label render={<span />} className="grow basis-0">
                        {title}
                      </Label>
                      {addButton}
                    </div>
                    {list}
                    <p className="text-xs text-muted-foreground">{description}</p>
                  </div>
                )}
              </ArgumentRows>
            </>
          )}
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label render={<span />} className="grow basis-0">
                {http ? <T>Headers</T> : <T>Environment variables</T>}
              </Label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => update({ variables: [...draft.variables, newVariableDraft()] })}
              >
                <PlusIcon aria-hidden />
                {http ? <T>Add header</T> : <T>Add variable</T>}
              </Button>
            </div>
            {draft.variables.map((variable) => (
              <VariableRow
                key={variable.id}
                variable={variable}
                http={http}
                problem={
                  problem?.field === "variable" && problem.id === variable.id ? problem : undefined
                }
                onChange={(patch) => updateVariable(variable.id, patch)}
                onRemove={() =>
                  update({ variables: draft.variables.filter(({ id }) => id !== variable.id) })
                }
              />
            ))}
            <p className="text-xs text-muted-foreground">
              <T>
                Write <code>{"${NAME}"}</code> to read a value from the environment's variables
                instead of saving it here.
              </T>
            </p>
          </div>
          {http ? null : (
            <label className="flex items-start justify-between gap-6 text-sm">
              <span className="grid gap-0.5">
                <span className="font-medium">{m(STARTUP_LABEL)}</span>
                <span className="text-xs text-muted-foreground">{m(STARTUP_HINT)}</span>
              </span>
              <Switch
                checked={draft.eager}
                disabled={saving || !canSetStartup}
                onCheckedChange={(eager) => update({ eager })}
              />
            </label>
          )}
          {http ? (
            <div className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label render={<span />}>
                  <T>Client registration</T>
                </Label>
                <ToggleGroup
                  aria-label={gt`Client registration`}
                  value={[draft.oauth.manual ? "manual" : "automatic"]}
                  onValueChange={(values) => {
                    const choice = values[0];
                    if (choice === "automatic" || choice === "manual") {
                      update({ oauth: { ...draft.oauth, manual: choice === "manual" } });
                    }
                  }}
                >
                  <ToggleGroupItem value="automatic">
                    <T>Automatic</T>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="manual">
                    <T>Manual</T>
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
              <p className="text-xs text-muted-foreground">
                {draft.oauth.manual ? (
                  <T>
                    Use a client you registered with the server, for servers such as Google's that
                    don't let T3 Code register one.
                  </T>
                ) : (
                  <T>
                    T3 Code registers a client itself when the server signs in with OAuth and allows
                    it.
                  </T>
                )}
              </p>
              {draft.oauth.manual ? (
                <>
                  <Field
                    label={<T>Client ID</T>}
                    problem={problem?.field === "clientId" ? problem : undefined}
                  >
                    <Input
                      value={draft.oauth.clientId}
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={problem?.field === "clientId"}
                      onChange={(event) =>
                        update({ oauth: { ...draft.oauth, clientId: event.target.value } })
                      }
                    />
                  </Field>
                  <Field label={<T>Client secret</T>}>
                    <Input
                      type="password"
                      value={draft.oauth.clientSecret}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={
                        draft.oauth.secretSaved
                          ? gt`Saved. Type to replace it.`
                          : gt`Only if the client has one`
                      }
                      onChange={(event) =>
                        update({ oauth: { ...draft.oauth, clientSecret: event.target.value } })
                      }
                    />
                  </Field>
                  <Field
                    label={<T>Issuer, if not the server's own</T>}
                    problem={problem?.field === "issuer" ? problem : undefined}
                  >
                    <Input
                      value={draft.oauth.issuer}
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="https://"
                      aria-invalid={problem?.field === "issuer"}
                      onChange={(event) =>
                        update({ oauth: { ...draft.oauth, issuer: event.target.value } })
                      }
                    />
                  </Field>
                  <Field
                    label={<T>Token endpoint, if not on the issuer's address</T>}
                    problem={problem?.field === "tokenEndpoint" ? problem : undefined}
                  >
                    <Input
                      value={draft.oauth.tokenEndpoint}
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="https://"
                      aria-invalid={problem?.field === "tokenEndpoint"}
                      onChange={(event) =>
                        update({ oauth: { ...draft.oauth, tokenEndpoint: event.target.value } })
                      }
                    />
                  </Field>
                </>
              ) : null}
            </div>
          ) : null}
          {mode.kind === "import" && mode.server.dropped.length > 0 ? (
            <p className="text-xs text-muted-foreground">
              {gt`T3 Code doesn't keep these settings: ${{ settings: mode.server.dropped.join(", ") }}.`}
            </p>
          ) : null}
          {removed ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              <T>This MCP server no longer exists.</T>
            </p>
          ) : null}
          {failure !== null ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          form={formId}
          disabled={saving || removed || !valid}
          aria-busy={saving}
        >
          {mode.kind === "edit" ? <T>Save</T> : <T>Add server</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

function Field({
  label,
  problem,
  children,
}: {
  readonly label: React.ReactNode;
  readonly problem?: McpServerDraftProblem | undefined;
  readonly children: React.ReactNode;
}) {
  return (
    <label className="grid gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {problem === undefined ? null : <ProblemText problem={problem} />}
    </label>
  );
}

function ProblemText({ problem }: { readonly problem: McpServerDraftProblem }) {
  const m = useMessages();
  return (
    <span role="alert" className="text-xs text-destructive-foreground">
      {m(draftProblemCopy(problem))}
    </span>
  );
}

function VariableRow({
  variable,
  http,
  problem,
  onChange,
  onRemove,
}: {
  readonly variable: McpVariableDraft;
  readonly http: boolean;
  readonly problem: McpServerDraftProblem | undefined;
  readonly onChange: (patch: Partial<McpVariableDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const saved = keepsSavedValue(variable);
  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
        <Input
          size="sm"
          className="sm:w-44 sm:shrink-0"
          value={variable.name}
          autoComplete="off"
          spellCheck={false}
          // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
          placeholder={http ? "Authorization" : "API_KEY"}
          aria-label={http ? gt`Header name` : gt`Variable name`}
          aria-invalid={problem?.reason === "name" || problem?.reason === "duplicate"}
          onChange={(event) => onChange({ name: event.target.value })}
        />
        <Input
          dir="ltr"
          size="sm"
          className="min-w-0 flex-1"
          type={variable.sensitive ? "password" : "text"}
          value={variable.value}
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? gt`Saved. Type to replace it.` : gt`Value`}
          aria-label={
            http
              ? gt`Value of header ${{ name: variable.name }}`
              : gt`Value of ${{ name: variable.name }}`
          }
          aria-invalid={problem?.reason === "value"}
          onChange={(event) => onChange({ value: event.target.value })}
        />
        <label className="flex shrink-0 items-center gap-2 text-sm">
          <Checkbox
            checked={variable.sensitive}
            // A saved secret becomes plain text only once its value is typed again.
            disabled={saved}
            onCheckedChange={(checked) => onChange({ sensitive: checked })}
          />
          <T>Secret</T>
        </label>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-destructive"
          aria-label={http ? gt`Remove header` : gt`Remove variable`}
          onClick={onRemove}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      {problem === undefined ? null : <ProblemText problem={problem} />}
    </div>
  );
}
