import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, McpServerConfig } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  AppText as Text,
  AppTextInput as TextInput,
  type AppTextInputProps,
} from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

/** Adds, edits or imports one of an environment's MCP servers, which every agent there gets. */
export function McpServerSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly mode: McpServerFormMode;
  /** After a server is added, by hand or from an agent's config. */
  readonly onAdded: (name: string, config: McpServerConfig) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { environmentId, mode } = props;
  // A failure's cause can hold what was typed, so it's shown here and not logged.
  const quiet = { reportFailure: false, reportDefect: false };
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, quiet);
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, quiet);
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
    const { name, config, result } = await saveServerDraft(mode, draft, {
      signOut: (input) => signOut({ environmentId, input }),
      save: (patch) => updateSettings({ environmentId, input: { patch } }),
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
      props.onClose();
      if (mode.kind !== "edit") props.onAdded(name, config);
      return;
    }
    setSaving(false);
    setFailure(
      isAtomCommandInterrupted(result)
        ? gt`The connection dropped before this finished.`
        : (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`The environment request failed.`),
    );
  };

  const http = draft.kind === "http";
  const problemIn = (field: McpServerDraftProblem["field"]) =>
    problem?.field === field ? m(draftProblemCopy(problem)) : undefined;
  return (
    <Sheet
      title={
        mode.kind === "add"
          ? gt`Add an MCP server`
          : mode.kind === "edit"
            ? gt`Edit ${{ server: mode.name }}`
            : gt`Add ${{ server: mode.name }} to T3 Code`
      }
      dismissDisabled={saving}
      onClose={props.onClose}
    >
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          {mode.kind === "import"
            ? gt`Every agent gets it from T3 Code. The agent's own config stays as it is.`
            : gt`Every agent in this environment gets it.`}
        </Text>
        <Field
          label={gt`Name`}
          value={draft.name}
          problem={problemIn("name")}
          editable={!saving && mode.kind !== "edit"}
          onChangeText={(name) => update({ name })}
        />
        {mode.kind === "add" ? (
          <LockedWhile saving={saving}>
            <SegmentedControl
              options={[
                { value: "stdio", label: gt`Command` },
                { value: "http", label: gt`URL` },
              ]}
              selected={draft.kind}
              onSelect={(kind) => update({ kind })}
            />
          </LockedWhile>
        ) : null}
        {http ? (
          <Field
            label={gt`URL`}
            value={draft.url}
            problem={problemIn("url")}
            editable={!saving}
            keyboardType="url"
            placeholder="https://"
            onChangeText={(url) => update({ url })}
          />
        ) : (
          <>
            <Field
              label={gt`Command`}
              value={draft.command}
              problem={problemIn("command")}
              editable={!saving}
              placeholder="npx"
              onChangeText={(command) => update({ command })}
            />
            <Field
              label={gt`Arguments, one per line`}
              value={draft.args}
              editable={!saving}
              multiline
              onChangeText={(args) => update({ args })}
            />
          </>
        )}
        <View className="gap-3">
          <Text accessibilityRole="header" className="text-sm font-t3-medium text-foreground">
            {http ? gt`Headers` : gt`Environment variables`}
          </Text>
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
            size="compact"
            label={http ? gt`Add header` : gt`Add variable`}
            disabled={saving}
            onPress={() => update({ variables: [...draft.variables, newVariableDraft()] })}
          />
          <Text className="font-sans text-xs text-foreground-muted">
            {m(VARIABLE_REFERENCE_HINT)}
          </Text>
        </View>
        {http ? (
          <View className="gap-3">
            <Text accessibilityRole="header" className="text-sm font-t3-medium text-foreground">
              {gt`Client registration`}
            </Text>
            <LockedWhile saving={saving}>
              <SegmentedControl
                options={[
                  { value: "automatic", label: gt`Automatic` },
                  { value: "manual", label: gt`Manual` },
                ]}
                selected={draft.oauth.manual ? "manual" : "automatic"}
                onSelect={(choice) => updateOauth({ manual: choice === "manual" })}
              />
            </LockedWhile>
            <Text className="font-sans text-xs text-foreground-muted">
              {draft.oauth.manual
                ? gt`Use a client you registered with the server, for servers such as Google's that don't let T3 Code register one.`
                : gt`T3 Code registers a client itself when the server signs in with OAuth and allows it.`}
            </Text>
            {draft.oauth.manual ? (
              <>
                <Field
                  label={gt`Client ID`}
                  value={draft.oauth.clientId}
                  problem={problemIn("clientId")}
                  editable={!saving}
                  onChangeText={(clientId) => updateOauth({ clientId })}
                />
                <LabelledField label={gt`Client secret`}>
                  <SecretField
                    label={gt`Client secret`}
                    placeholder={
                      draft.oauth.secretSaved
                        ? gt`Saved. Type to replace it.`
                        : gt`Only if the client has one`
                    }
                    value={draft.oauth.clientSecret}
                    saving={saving}
                    onChangeText={(clientSecret) => updateOauth({ clientSecret })}
                  />
                </LabelledField>
                <Field
                  label={gt`Issuer, if not the server's own`}
                  value={draft.oauth.issuer}
                  problem={problemIn("issuer")}
                  editable={!saving}
                  keyboardType="url"
                  placeholder="https://"
                  onChangeText={(issuer) => updateOauth({ issuer })}
                />
                <Field
                  label={gt`Token endpoint, if not on the issuer's address`}
                  value={draft.oauth.tokenEndpoint}
                  problem={problemIn("tokenEndpoint")}
                  editable={!saving}
                  keyboardType="url"
                  placeholder="https://"
                  onChangeText={(tokenEndpoint) => updateOauth({ tokenEndpoint })}
                />
              </>
            ) : null}
          </View>
        ) : null}
        {mode.kind === "import" && mode.server.dropped.length > 0 ? (
          <Text className="font-sans text-xs text-foreground-muted">
            {gt`T3 Code doesn't keep these settings: ${{ settings: mode.server.dropped.join(", ") }}.`}
          </Text>
        ) : null}
        {removed ? <ProblemText>{gt`This MCP server no longer exists.`}</ProblemText> : null}
        {/* On a long form the field with the problem can be scrolled out of view. */}
        {problem === undefined ? null : <ProblemText>{m(draftProblemCopy(problem))}</ProblemText>}
        {failure === null ? null : <ProblemText>{failure}</ProblemText>}
        <Button
          label={mode.kind === "edit" ? gt`Save` : gt`Add server`}
          tone="primary"
          fullWidth
          loading={saving}
          disabled={saving || removed}
          onPress={() => void submit()}
        />
        <Button
          label={gt`Cancel`}
          tone="secondary"
          fullWidth
          disabled={saving}
          onPress={props.onClose}
        />
      </ScrollView>
    </Sheet>
  );
}

/** The native segmented control moves its own highlight, so a tap must not reach it. */
function LockedWhile(props: { readonly saving: boolean; readonly children: ReactNode }) {
  return (
    <View
      pointerEvents={props.saving ? "none" : "auto"}
      className={props.saving ? "opacity-50" : undefined}
    >
      {props.children}
    </View>
  );
}

function ProblemText(props: { readonly children: string }) {
  return (
    <Text
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="font-sans text-sm text-danger-foreground"
    >
      {props.children}
    </Text>
  );
}

function LabelledField(props: {
  readonly label: string;
  readonly problem?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-1.5">
      <Text className="text-sm font-t3-medium text-foreground-muted">{props.label}</Text>
      {props.children}
      {props.problem === undefined ? null : <ProblemText>{props.problem}</ProblemText>}
    </View>
  );
}

/** A labelled field for names, commands and addresses, which the keyboard must not rewrite. */
function Field({
  label,
  problem,
  value,
  onChangeText,
  ...input
}: Pick<AppTextInputProps, "editable" | "keyboardType" | "multiline" | "placeholder"> & {
  readonly label: string;
  readonly problem?: string | undefined;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
}) {
  return (
    <LabelledField label={label} problem={problem}>
      <TextInput
        {...input}
        accessibilityLabel={label}
        value={value}
        onChangeText={(next) => onChangeText(plainTypedText(value, next))}
        className={
          input.multiline
            ? "min-h-24 font-mono"
            : input.editable === false
              ? "text-foreground-muted"
              : undefined
        }
        textAlignVertical={input.multiline ? "top" : "center"}
        autoCorrect={false}
        autoCapitalize="none"
        autoComplete="off"
        textContentType="none"
        importantForAutofill="no"
        spellCheck={false}
      />
    </LabelledField>
  );
}

function SecretField(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly secret?: boolean;
  readonly saving: boolean;
  readonly onChangeText: (value: string) => void;
}) {
  const secret = props.secret !== false;
  return (
    <SecretTextInput
      accessibilityLabel={props.label}
      placeholder={props.placeholder}
      secret={secret}
      // iOS offers to save a masked field that leaves the screen with text in it as a password.
      value={secret && props.saving && Platform.OS === "ios" ? "" : props.value}
      onChangeText={(next) => {
        if (!props.saving) props.onChangeText(secret ? next : plainTypedText(props.value, next));
      }}
      editable={!props.saving}
      onSubmitEditing={() => undefined}
    />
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
  const gt = useGT();
  const m = useMessages();
  const { variable, http, saving } = props;
  const saved = keepsSavedValue(variable);
  return (
    <View className="gap-3 rounded-2xl border border-border-subtle p-3">
      <Field
        label={http ? gt`Header name` : gt`Variable name`}
        value={variable.name}
        editable={!saving}
        // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
        placeholder={http ? "Authorization" : "API_KEY"}
        onChangeText={(name) => props.onChange({ name })}
      />
      <LabelledField label={gt`Value`}>
        <SecretField
          label={
            http
              ? gt`Value of header ${{ name: variable.name }}`
              : gt`Value of ${{ name: variable.name }}`
          }
          placeholder={saved ? gt`Saved. Type to replace it.` : gt`Value`}
          value={variable.value}
          secret={variable.sensitive}
          saving={saving}
          onChangeText={(value) => props.onChange({ value })}
        />
      </LabelledField>
      {props.problem === undefined ? null : (
        <ProblemText>{m(draftProblemCopy(props.problem))}</ProblemText>
      )}
      <View className="flex-row items-center justify-between gap-3">
        <View className="flex-row items-center gap-3">
          <ThemedSwitch
            accessibilityLabel={gt`Secret`}
            value={variable.sensitive}
            // A saved secret becomes plain text only once its value is typed again.
            disabled={saving || saved}
            onValueChange={(sensitive) => props.onChange({ sensitive })}
          />
          <Text className="text-sm text-foreground">{gt`Secret`}</Text>
        </View>
        <Button
          label={gt`Remove`}
          accessibilityLabel={http ? gt`Remove header` : gt`Remove variable`}
          tone="text"
          size="compact"
          disabled={saving}
          onPress={props.onRemove}
        />
      </View>
    </View>
  );
}
