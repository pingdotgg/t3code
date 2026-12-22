import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  draftProblem,
  draftProblemCopy,
  initialDraft,
  keepsSavedValue,
  newVariableDraft,
  saveServerDraft,
  takenServerNames,
  VARIABLE_REFERENCE_HINT,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpServerFormMode,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import { plainTypedText } from "@t3tools/client-runtime/typed-text";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, McpServerConfig } from "@t3tools/contracts";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { renderRoot, Text, TextInput, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SecureTextField } from "../../ui/SecureTextField.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Switch } from "./controls.tsx";

interface SheetTarget {
  readonly environmentId: EnvironmentId;
  readonly mode: McpServerFormMode;
  /** After a server is added and the sheet has closed, so another sheet can open over the page. */
  readonly onAdded: (name: string, config: McpServerConfig) => void;
}

// One native sheet, reused; `session` keeps a save that lands after a close from acting on the next.
const sheetTargetAtom = Atom.make<(SheetTarget & { readonly session: number }) | null>(null).pipe(
  Atom.keepAlive,
);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());
const isOpen = (session: number) => appAtomRegistry.get(sheetTargetAtom)?.session === session;

const sheetTitle = (mode: McpServerFormMode) =>
  mode.kind === "add"
    ? mNow(msg("Add an MCP server"))
    : mode.kind === "edit"
      ? mNow(msg`Edit ${{ server: mode.name }}`)
      : mNow(msg`Add ${{ server: mode.name }} to T3 Code`);

/** apps/mobile's McpServerSheet: adds, edits or imports one of an environment's MCP servers. */
export function openMcpServerSheet(target: SheetTarget): void {
  const session = ++sessions;
  let added: Parameters<SheetTarget["onAdded"]> | undefined;
  appAtomRegistry.set(sheetTargetAtom, {
    ...target,
    session,
    onAdded: (name, config) => {
      if (isOpen(session)) added = [name, config];
      else target.onAdded(name, config);
    },
  });
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    sheetTitle(target.mode),
    "",
    () => {},
    () => {
      if (isOpen(session)) appAtomRegistry.set(sheetTargetAtom, null);
      if (added !== undefined) target.onAdded(...added);
    },
  );
}

function SheetContent() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : <McpServerForm key={target.session} {...target} />;
}

const quiet = { reportFailure: false, reportDefect: false } as const;

function McpServerForm(props: SheetTarget & { readonly session: number }) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, mode } = props;
  const names = Object.keys(
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.mcpServers ?? {},
  );
  const [draft, setDraft] = useState(() => initialDraft(mode));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const taken = takenServerNames(mode, names);
  // Another client or an agent can remove the server while this is open, and saving would add it
  // back. Once gone it stays gone, so a replacement with the same name is never overwritten.
  const [removed, setRemoved] = useState(false);
  if (!removed && mode.kind === "edit" && !names.includes(mode.name)) setRemoved(true);
  const problem = attempted ? draftProblem(draft, taken) : undefined;

  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateOauth = (patch: Partial<McpServerDraft["oauth"]>) =>
    setDraft((current) => ({ ...current, oauth: { ...current.oauth, ...patch } }));
  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) =>
    setDraft((current) => ({
      ...current,
      variables: current.variables.map((variable) =>
        variable.id === id ? { ...variable, ...patch } : variable,
      ),
    }));

  const submit = async () => {
    setAttempted(true);
    if (saving || removed || draftProblem(draft, taken) !== undefined) return;
    setSaving(true);
    setFailure(null);
    // A failure's cause can hold what was typed, so it's shown here and not logged.
    const { name, config, result } = await saveServerDraft(mode, draft, {
      signOut: (input) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.mcpGatewaySignOut,
          { environmentId, input },
          quiet,
        ),
      save: (patch) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId, input: { patch } },
          quiet,
        ),
      hasServer: (server) =>
        Object.hasOwn(
          appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.mcpServers ?? {},
          server,
        ),
    });
    if (result === null) {
      setSaving(false);
      setRemoved(true);
      return;
    }
    if (result._tag === "Success") {
      if (mode.kind !== "edit") props.onAdded(name, config);
      if (isOpen(props.session)) uikit().dismissSheet();
      return;
    }
    setSaving(false);
    setFailure(formatQueryError(result.cause, mNow));
  };

  const http = draft.kind === "http";
  const problemIn = (field: McpServerDraftProblem["field"]) =>
    problem?.field === field ? m(draftProblemCopy(problem)) : undefined;
  return (
    <ScrollPage
      lazy
      gap={20}
      paddingTop={20}
      paddingBottom={20}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Hint size={14}>
        {mode.kind === "import"
          ? m(msg("Every agent gets it from T3 Code. The agent's own config stays as it is."))
          : m(msg("Every agent in this environment gets it."))}
      </Hint>
      <Field
        label={m(msg("Name"))}
        value={draft.name}
        problem={problemIn("name")}
        editable={!saving && mode.kind !== "edit"}
        onChange={(name) => update({ name })}
      />
      {mode.kind === "add" ? (
        <SegmentedControl
          options={[
            { value: "stdio", label: m(msg("Command")) },
            { value: "http", label: m(msg("URL")) },
          ]}
          selected={draft.kind}
          disabled={saving}
          onSelect={(kind) => update({ kind })}
        />
      ) : null}
      {http ? (
        <Field
          key="url"
          label={m(msg("URL"))}
          value={draft.url}
          problem={problemIn("url")}
          editable={!saving}
          placeholder="https://"
          onChange={(url) => update({ url })}
        />
      ) : (
        <Field
          key="command"
          label={m(msg("Command"))}
          value={draft.command}
          problem={problemIn("command")}
          editable={!saving}
          placeholder="npx"
          onChange={(command) => update({ command })}
        />
      )}
      {http ? null : (
        <Field
          label={m(msg("Arguments, one per line"))}
          value={draft.args}
          editable={!saving}
          multiline
          onChange={(args) => update({ args })}
        />
      )}
      <View layout={{ gap: 12 }}>
        <Heading>{http ? m(msg("Headers")) : m(msg("Environment variables"))}</Heading>
        {draft.variables.map((variable) => (
          <VariableFields
            key={variable.id}
            variable={variable}
            http={http}
            saving={saving}
            problem={
              problem?.field === "variable" && problem.id === variable.id ? problem : undefined
            }
            onChange={(patch) => updateVariable(variable.id, patch)}
            onRemove={() =>
              update({ variables: draft.variables.filter(({ id }) => id !== variable.id) })
            }
          />
        ))}
        <Button
          icon="plus"
          compact
          label={http ? m(msg("Add header")) : m(msg("Add variable"))}
          disabled={saving}
          onPress={() => update({ variables: [...draft.variables, newVariableDraft()] })}
        />
        <Hint>{m(VARIABLE_REFERENCE_HINT)}</Hint>
      </View>
      {http ? (
        <View layout={{ gap: 12 }}>
          <Heading>{m(msg("Client registration"))}</Heading>
          <SegmentedControl
            options={[
              { value: "automatic", label: m(msg("Automatic")) },
              { value: "manual", label: m(msg("Manual")) },
            ]}
            selected={draft.oauth.manual ? "manual" : "automatic"}
            disabled={saving}
            onSelect={(choice) => updateOauth({ manual: choice === "manual" })}
          />
          <Hint>
            {draft.oauth.manual
              ? m(
                  msg(
                    "Use a client you registered with the server, for servers such as Google's that don't let T3 Code register one.",
                  ),
                )
              : m(
                  msg(
                    "T3 Code registers a client itself when the server signs in with OAuth and allows it.",
                  ),
                )}
          </Hint>
          {draft.oauth.manual ? (
            <View layout={{ gap: 20, paddingTop: 8 }}>
              <Field
                label={m(msg("Client ID"))}
                value={draft.oauth.clientId}
                problem={problemIn("clientId")}
                editable={!saving}
                onChange={(clientId) => updateOauth({ clientId })}
              />
              <LabelledField label={m(msg("Client secret"))}>
                <SecretField
                  placeholder={
                    draft.oauth.secretSaved
                      ? m(msg("Saved. Type to replace it."))
                      : m(msg("Only if the client has one"))
                  }
                  value={draft.oauth.clientSecret}
                  editable={!saving}
                  onChange={(clientSecret) => updateOauth({ clientSecret })}
                />
              </LabelledField>
              <Field
                label={m(msg("Issuer, if not the server's own"))}
                value={draft.oauth.issuer}
                problem={problemIn("issuer")}
                editable={!saving}
                placeholder="https://"
                onChange={(issuer) => updateOauth({ issuer })}
              />
              <Field
                label={m(msg("Token endpoint, if not on the issuer's address"))}
                value={draft.oauth.tokenEndpoint}
                problem={problemIn("tokenEndpoint")}
                editable={!saving}
                placeholder="https://"
                onChange={(tokenEndpoint) => updateOauth({ tokenEndpoint })}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      {mode.kind === "import" && mode.server.dropped.length > 0 ? (
        <Hint>
          {m(
            msg`T3 Code doesn't keep these settings: ${{ settings: mode.server.dropped.join(", ") }}.`,
          )}
        </Hint>
      ) : null}
      {removed ? <ProblemText>{m(msg("This MCP server no longer exists."))}</ProblemText> : null}
      {/* On a long form the field with the problem can be scrolled out of view. */}
      {problem === undefined ? null : <ProblemText>{m(draftProblemCopy(problem))}</ProblemText>}
      {failure === null ? null : <ProblemText>{failure}</ProblemText>}
      <Button
        label={mode.kind === "edit" ? m(msg("Save")) : m(msg("Add server"))}
        tone="primary"
        fullWidth
        disabled={saving || removed}
        onPress={() => void submit()}
      />
      <Button
        label={m(msg("Cancel"))}
        tone="secondary"
        fullWidth
        onPress={() => {
          if (isOpen(props.session)) uikit().dismissSheet();
        }}
      />
    </ScrollPage>
  );
}

function Hint(props: { readonly children: string; readonly size?: number }) {
  const theme = useTheme();
  return (
    <Text fontSize={props.size ?? 13} color={theme.muted} numberOfLines={0}>
      {props.children}
    </Text>
  );
}

function Heading(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={15} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
      {props.children}
    </Text>
  );
}

function ProblemText(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={14} color={theme.danger} numberOfLines={0}>
      {props.children}
    </Text>
  );
}

function LabelledField(props: {
  readonly label: string;
  readonly problem?: string | undefined;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={14} fontWeight="medium" color={theme.muted} numberOfLines={0}>
        {props.label}
      </Text>
      {props.children}
      {props.problem === undefined ? null : <ProblemText>{props.problem}</ProblemText>}
    </View>
  );
}

/** A box for names, commands and addresses, which the keyboard must not rewrite. */
function PlainField(props: {
  readonly value: string;
  readonly placeholder?: string | undefined;
  readonly editable: boolean;
  readonly multiline?: boolean | undefined;
  readonly onChange: (value: string) => void;
}) {
  const theme = useTheme();
  const multiline = props.multiline === true;
  return (
    <TextInput
      defaultValue={props.value}
      placeholder={props.placeholder ?? ""}
      multiline={multiline}
      onTextChanged={(change) => props.onChange(change.text)}
      onBeforeTextChange={(edit) =>
        props.editable ? plainTypedText(edit.text, edit.proposedText) : edit.text
      }
      layout={{
        ...(multiline
          ? { minHeight: 96, paddingTop: 12, paddingBottom: 12 }
          : { height: FIELD_HEIGHT }),
        paddingLeft: 14,
        paddingRight: 14,
        borderWidth: 1,
      }}
      style={{
        background: theme.inputBackground,
        cornerRadius: 16,
        borderColor: theme.inputBorder,
        opacity: props.editable ? 1 : 0.6,
      }}
    />
  );
}

const FIELD_HEIGHT = 48;

function Field({
  label,
  problem,
  ...input
}: Parameters<typeof PlainField>[0] & {
  readonly label: string;
  readonly problem?: string | undefined;
}) {
  return (
    <LabelledField label={label} problem={problem}>
      <PlainField {...input} />
    </LabelledField>
  );
}

const HIDDEN_VALUE = "••••••••";

/**
 * The native masked field starts empty, so a value typed before it was mounted (marked Secret
 * afterwards, or its section was hidden) shows as dots in the placeholder. It stays until it's
 * replaced, or cleared with the button only such a value has.
 */
function SecretField(props: {
  readonly placeholder: string;
  readonly value: string;
  readonly editable: boolean;
  readonly onChange: (value: string) => void;
}) {
  const theme = useTheme();
  const [typed, setTyped] = useState(false);
  return (
    <View
      layout={{
        height: FIELD_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 14,
        paddingRight: 8,
        borderWidth: 1,
      }}
      style={{
        background: theme.inputBackground,
        cornerRadius: 16,
        borderColor: theme.inputBorder,
      }}
    >
      <View layout={{ flex: 1 }}>
        <SecureTextField
          placeholder={props.value === "" ? props.placeholder : HIDDEN_VALUE}
          editable={props.editable}
          onChangeText={(value) => {
            setTyped(true);
            props.onChange(value);
          }}
        />
      </View>
      {props.value === "" || typed ? null : (
        <Pressable
          disabled={!props.editable}
          onPress={() => props.onChange("")}
          layout={{ width: 32, height: 44, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={15} color={theme.muted} />
        </Pressable>
      )}
    </View>
  );
}

function VariableFields(props: {
  readonly variable: McpVariableDraft;
  readonly http: boolean;
  readonly saving: boolean;
  readonly problem: McpServerDraftProblem | undefined;
  readonly onChange: (patch: Partial<McpVariableDraft>) => void;
  readonly onRemove: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { variable, http, saving } = props;
  const saved = keepsSavedValue(variable);
  const placeholder = saved ? m(msg("Saved. Type to replace it.")) : m(msg("Value"));
  return (
    <View
      layout={{ gap: 12, padding: 12, borderWidth: 1 }}
      style={{ borderColor: theme.separator, cornerRadius: 20 }}
    >
      <Field
        label={http ? m(msg("Header name")) : m(msg("Variable name"))}
        value={variable.name}
        editable={!saving}
        // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
        placeholder={http ? "Authorization" : "API_KEY"}
        onChange={(name) => props.onChange({ name })}
      />
      <LabelledField label={m(msg("Value"))}>
        {variable.sensitive ? (
          <SecretField
            placeholder={placeholder}
            value={variable.value}
            editable={!saving}
            onChange={(value) => props.onChange({ value })}
          />
        ) : (
          <PlainField
            placeholder={placeholder}
            value={variable.value}
            editable={!saving}
            onChange={(value) => props.onChange({ value })}
          />
        )}
      </LabelledField>
      {props.problem === undefined ? null : (
        <ProblemText>{m(draftProblemCopy(props.problem))}</ProblemText>
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Switch
          value={variable.sensitive}
          // A saved secret becomes plain text only once its value is typed again.
          disabled={saving || saved}
          onChange={(sensitive) => props.onChange({ sensitive })}
        />
        <Text fontSize={15} color={theme.foreground} layout={{ flex: 1 }}>
          {m(msg("Secret"))}
        </Text>
        <Button
          label={m(msg("Remove"))}
          tone="text"
          compact
          disabled={saving}
          onPress={props.onRemove}
        />
      </View>
    </View>
  );
}
