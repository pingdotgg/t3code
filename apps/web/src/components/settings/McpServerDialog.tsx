import type { AgentMcpServer, EnvironmentId, McpServerConfig } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import {
  configOf,
  draftOf,
  draftProblem,
  keepsSavedValue,
  newVariableDraft,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpVariableDraft,
} from "./mcpServerForm.logic";

type Mode =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly name: string; readonly config: McpServerConfig }
  | { readonly kind: "import"; readonly name: string; readonly server: AgentMcpServer };

/** Adding, editing and importing an environment's MCP servers, which every agent there gets. */
export function useMcpServerDialog(options: {
  readonly environmentId: EnvironmentId;
  /** The environment's server names. */
  readonly names: ReadonlySet<string>;
  /** After a server is added, by hand or from an agent's config. */
  readonly onAdded?: (name: string, config: McpServerConfig) => void;
}) {
  const [session, setSession] = useState<{ readonly mode: Mode; readonly id: number } | null>(null);
  // Never reset, so a save that finishes late can't match a dialog opened after it.
  const sessions = useRef(0);
  const open = (mode: Mode) => setSession({ mode, id: ++sessions.current });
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
            names={options.names}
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
    edit: (name: string, config: McpServerConfig) => open({ kind: "edit", name, config }),
    importServer: (server: AgentMcpServer, name: string) => open({ kind: "import", name, server }),
    dialog,
  };
}

function initialDraft(mode: Mode): McpServerDraft {
  switch (mode.kind) {
    case "add":
      return draftOf("");
    case "edit":
      return draftOf(mode.name, mode.config.transport);
    case "import":
      return draftOf(mode.name, mode.server.transport);
  }
}

function McpServerForm({
  mode,
  environmentId,
  names,
  onAdded,
  onClose,
}: {
  readonly mode: Mode;
  readonly environmentId: EnvironmentId;
  readonly names: ReadonlySet<string>;
  readonly onAdded?: (name: string, config: McpServerConfig) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const [draft, setDraft] = useState(() => initialDraft(mode));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const taken = new Set([...names].filter((name) => mode.kind !== "edit" || name !== mode.name));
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
    if (removed || draftProblem(draft, taken) !== undefined) return;
    const name = draft.name.trim();
    const config = configOf(draft, mode.kind === "edit" ? mode.config : undefined);
    setSaving(true);
    setFailure(null);
    // T3's sign-in belongs to the server's address: a new one would strand the old grant, out of
    // reach of Sign out and Remove, and moving back would revive it. So it goes first.
    const previous = mode.kind === "edit" ? mode.config.transport : undefined;
    const moved =
      previous?.type === "http" &&
      (config.transport.type !== "http" || config.transport.url !== previous.url);
    const signedOut = moved ? await signOut({ environmentId, input: { server: name } }) : undefined;
    const result =
      signedOut?._tag === "Failure"
        ? signedOut
        : await save({
            environmentId,
            input: { patch: { mcpServers: { [name]: config } } },
          });
    setSaving(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onClose();
    if (mode.kind !== "edit") onAdded?.(name, config);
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
          {mode.kind === "import" ? (
            <T>Every agent gets it from T3 Code. The agent's own config stays as it is.</T>
          ) : (
            <T>Every agent in this environment gets it.</T>
          )}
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
                  value={draft.command}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="npx"
                  aria-invalid={problem?.field === "command"}
                  onChange={(event) => update({ command: event.target.value })}
                />
              </Field>
              <Field label={<T>Arguments, one per line</T>}>
                <Textarea
                  value={draft.args}
                  rows={3}
                  spellCheck={false}
                  onChange={(event) => update({ args: event.target.value })}
                />
              </Field>
            </>
          )}
          {http ? (
            <div className="grid gap-2">
              <Label render={<span />}>
                <T>Allowed tools</T>
              </Label>
              <ToggleGroup
                aria-label={gt`Allowed tools`}
                value={[draft.selectedTools ? "selected" : "all"]}
                onValueChange={([value]) => {
                  if (value) update({ selectedTools: value === "selected" });
                }}
              >
                <ToggleGroupItem value="all">
                  <T>All tools</T>
                </ToggleGroupItem>
                <ToggleGroupItem value="selected">
                  <T>Selected tools only</T>
                </ToggleGroupItem>
              </ToggleGroup>
              {draft.selectedTools ? (
                <>
                  <Field label={<T>Tool names, one per line</T>}>
                    <Textarea
                      rows={3}
                      spellCheck={false}
                      value={draft.toolNames}
                      onChange={(event) => update({ toolNames: event.target.value })}
                    />
                  </Field>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Only exact names are allowed. New tools are blocked. Requires the MCP gateway
                      and a T3 Code sign-in.
                    </T>
                  </p>
                </>
              ) : null}
            </div>
          ) : null}
          <div className="grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <Label render={<span />}>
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
        <Button type="submit" form={formId} disabled={saving || removed} aria-busy={saving}>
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
  const message = (() => {
    switch (problem.field) {
      case "name":
        return problem.reason === "taken" ? (
          <T>T3 Code already has a server with this name.</T>
        ) : (
          <T>Use lowercase letters, digits, - and _, starting with a letter.</T>
        );
      case "command":
        return <T>Enter the command that starts the server.</T>;
      case "url":
        return problem.reason === "missing" ? (
          <T>Enter the server's URL.</T>
        ) : (
          <T>Enter an http:// or https:// URL.</T>
        );
      case "clientId":
        return <T>Enter the client ID you registered.</T>;
      case "issuer":
      case "tokenEndpoint":
        return <T>Enter an http:// or https:// URL.</T>;
      case "variable":
        return problem.reason === "name" ? (
          <T>Give it a name without spaces.</T>
        ) : problem.reason === "duplicate" ? (
          <T>This name is already used above.</T>
        ) : (
          <T>Enter a value, or remove it.</T>
        );
    }
  })();
  return (
    <span role="alert" className="text-xs text-destructive-foreground">
      {message}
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
