import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  draftProblem,
  draftProblemCopy,
  draftProblemSection,
  initialDraft,
  isBlankVariable,
  keepsSavedValue,
  newVariableDraft,
  saveServerDraft,
  STARTUP_HINT,
  STARTUP_LABEL,
  takenServerNames,
  VARIABLE_REFERENCE_HINT,
  type McpServerDraft,
  type McpServerFormMode,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { mcpStartupChoice } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId, McpServerConfig } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode, type Ref } from "react";
import { Keyboard, Platform, ScrollView, View, type ScrollViewInstance } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { SHEET_BAR_OVERLAP, useSheetContentBottomInset } from "../../components/ui/useBarInset";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type FormSection = ReturnType<typeof draftProblemSection>;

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
  const { environmentId, mode } = props;
  // A failure's cause can hold what was typed, so it's shown here and not logged.
  const quiet = { reportFailure: false, reportDefect: false };
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, quiet);
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, quiet);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const names = Object.keys(settings?.mcpServers ?? {});
  const startup = mcpStartupChoice(
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.managedPolicy,
  );
  const [draft, setDraft] = useState(() => initialDraft(mode, settings?.eagerMcpServers ?? []));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const taken = takenServerNames(mode, names);
  // Another client or an agent can remove the server while this is open, and saving would add it
  // back. Once gone it stays gone, so a replacement with the same name is never overwritten.
  const [removed, setRemoved] = useState(false);
  if (!removed && mode.kind === "edit" && !names.includes(mode.name)) setRemoved(true);
  const problem = attempted ? draftProblem(draft, taken) : undefined;
  const [variableId, setVariableId] = useState<number | null>(null);
  const variable = draft.variables.find(({ id }) => id === variableId);
  const scroll = useRef<ScrollViewInstance | null>(null);
  const sectionTops = useRef(new Map<FormSection, number>());
  const showSection = (section: FormSection) =>
    scroll.current?.scrollTo({ y: (sectionTops.current.get(section) ?? 0) - SHEET_BAR_OVERLAP });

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
    Keyboard.dismiss();
    if (saving || removed) return;
    const found = draftProblem(draft, taken);
    if (found !== undefined) {
      showSection(draftProblemSection(found));
      return;
    }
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
      canSetStartup: startup === "editable",
    });
    if (result === null) {
      setSaving(false);
      setRemoved(true);
      showSection("server");
      return;
    }
    if (result._tag === "Success") {
      props.onClose();
      if (mode.kind !== "edit") props.onAdded(name, config);
      return;
    }
    setSaving(false);
    showSection("server");
    setFailure(
      isAtomCommandInterrupted(result)
        ? gt`The connection dropped before this finished.`
        : (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`The environment request failed.`),
    );
  };

  const http = draft.kind === "http";
  const problemIn = (section: FormSection) =>
    problem !== undefined && draftProblemSection(problem) === section
      ? m(draftProblemCopy(problem))
      : undefined;
  const leaveVariable = (id: number) => {
    setVariableId((current) => (current === id ? null : current));
    setDraft((current) => ({
      ...current,
      variables: current.variables.filter((entry) => entry.id !== id || !isBlankVariable(entry)),
    }));
  };
  return (
    <Sheet
      title={
        mode.kind === "add"
          ? gt`Add an MCP server`
          : mode.kind === "edit"
            ? gt`Edit ${{ server: mode.name }}`
            : gt`Add ${{ server: mode.name }} to T3 Code`
      }
      fullHeight
      dismissDisabled={saving}
      confirm={{
        label: mode.kind === "edit" ? gt`Save` : gt`Add server`,
        disabled: removed,
        loading: saving,
        onPress: () => void submit(),
      }}
      page={
        variable && {
          title: http ? gt`Header` : gt`Environment variable`,
          onBack: () => leaveVariable(variable.id),
          children: (
            <VariablePage
              variable={variable}
              http={http}
              problem={
                problem?.field === "variable" && problem.id === variable.id
                  ? m(draftProblemCopy(problem))
                  : undefined
              }
              onChange={(patch) => updateVariable(variable.id, patch)}
              onRemove={() => {
                setVariableId(null);
                update({ variables: draft.variables.filter(({ id }) => id !== variable.id) });
              }}
            />
          ),
        }
      }
      onClose={props.onClose}
    >
      <FormScrollView ref={scroll}>
        {mode.kind === "add" ? (
          <ListSection title={gt`How T3 Code reaches it`} separated>
            <ListChoiceRow
              label={gt`Command`}
              selected={!http}
              disabled={saving}
              onPress={() => update({ kind: "stdio" })}
            />
            <ListChoiceRow
              label={gt`URL`}
              selected={http}
              disabled={saving}
              onPress={() => update({ kind: "http" })}
            />
          </ListSection>
        ) : null}
        <View
          onLayout={({ nativeEvent }) => {
            sectionTops.current.set("server", nativeEvent.layout.y);
          }}
        >
          <ListSection
            separated
            problem={
              removed
                ? gt`This MCP server no longer exists.`
                : (problemIn("server") ?? failure ?? undefined)
            }
            footer={[
              mode.kind === "import"
                ? gt`Every agent gets it from T3 Code. The agent's own config stays as it is.`
                : gt`Every agent in this environment gets it.`,
              ...(mode.kind === "import" && mode.server.dropped.length > 0
                ? [
                    gt`T3 Code doesn't keep these settings: ${{ settings: mode.server.dropped.join(", ") }}.`,
                  ]
                : []),
            ].join("\n")}
          >
            <ListInputRow
              label={gt`Name`}
              value={draft.name}
              keyboard="verbatim"
              placeholder="my-server"
              disabled={saving || mode.kind === "edit"}
              onChangeText={(name) => update({ name })}
            />
            {http ? (
              <ListInputRow
                key="url"
                label={gt`URL`}
                value={draft.url}
                keyboard="url"
                disabled={saving}
                placeholder="https://"
                onChangeText={(url) => update({ url })}
              />
            ) : (
              <ListInputRow
                key="command"
                label={gt`Command`}
                value={draft.command}
                keyboard="verbatim"
                disabled={saving}
                placeholder="npx"
                onChangeText={(command) => update({ command })}
              />
            )}
          </ListSection>
        </View>
        {http ? null : (
          <ListSection title={gt`Arguments`} footer={gt`One per line`}>
            <ListInputRow
              accessibilityLabel={gt`Arguments`}
              value={draft.args}
              keyboard="verbatim"
              disabled={saving}
              multiline
              onChangeText={(args) => update({ args })}
            />
          </ListSection>
        )}
        <View
          onLayout={({ nativeEvent }) => {
            sectionTops.current.set("variables", nativeEvent.layout.y);
          }}
        >
          <ListSection
            title={http ? gt`Headers` : gt`Environment variables`}
            separated
            problem={problemIn("variables")}
            footer={m(VARIABLE_REFERENCE_HINT)}
          >
            {draft.variables.map((entry) => (
              <ListRow
                key={entry.id}
                label={entry.name.trim() || gt`Unnamed`}
                detail={entry.sensitive ? gt`Secret` : entry.value}
                tone={
                  problem?.field === "variable" && problem.id === entry.id ? "danger" : "default"
                }
                disabled={saving}
                onPress={() => setVariableId(entry.id)}
              />
            ))}
            <ListActionRow
              icon="plus"
              label={http ? gt`Add header` : gt`Add variable`}
              disabled={saving}
              onPress={() => {
                const added = newVariableDraft();
                update({ variables: [...draft.variables, added] });
                setVariableId(added.id);
              }}
            />
          </ListSection>
        </View>
        {http || startup === null ? null : (
          <ListSection footer={m(STARTUP_HINT)}>
            <ListToggleRow
              label={m(STARTUP_LABEL)}
              value={draft.eager}
              disabled={saving || startup === "locked"}
              onValueChange={(eager) => update({ eager })}
            />
          </ListSection>
        )}
        {http ? (
          <View
            onLayout={({ nativeEvent }) => {
              sectionTops.current.set("client", nativeEvent.layout.y);
            }}
          >
            <ListSection
              title={gt`Client registration`}
              separated
              problem={problemIn("client")}
              footer={
                draft.oauth.manual
                  ? [
                      gt`Use a client you registered with the server, for servers such as Google's that don't let T3 Code register one.`,
                      gt`Set the issuer only if it isn't the server itself, and the token endpoint only if it isn't on the issuer's address.`,
                    ].join("\n")
                  : gt`T3 Code registers a client itself when the server signs in with OAuth and allows it.`
              }
            >
              <ListChoiceRow
                label={gt`Automatic`}
                selected={!draft.oauth.manual}
                disabled={saving}
                onPress={() => updateOauth({ manual: false })}
              />
              <ListChoiceRow
                label={gt`Manual`}
                selected={draft.oauth.manual}
                disabled={saving}
                onPress={() => updateOauth({ manual: true })}
              />
              {draft.oauth.manual
                ? [
                    <ListInputRow
                      key="client-id"
                      label={gt`Client ID`}
                      value={draft.oauth.clientId}
                      keyboard="verbatim"
                      disabled={saving}
                      onChangeText={(clientId) => updateOauth({ clientId })}
                    />,
                    <ListInputRow
                      key="client-secret"
                      label={gt`Client secret`}
                      secret
                      stored={draft.oauth.secretSaved}
                      placeholder={gt`Only if the client has one`}
                      // iOS offers to save a masked field that leaves the screen with text in it.
                      value={saving && Platform.OS === "ios" ? "" : draft.oauth.clientSecret}
                      disabled={saving}
                      onChangeText={(clientSecret) => updateOauth({ clientSecret })}
                    />,
                    <ListInputRow
                      key="issuer"
                      label={gt`Issuer`}
                      value={draft.oauth.issuer}
                      keyboard="url"
                      disabled={saving}
                      placeholder="https://"
                      onChangeText={(issuer) => updateOauth({ issuer })}
                    />,
                    <ListInputRow
                      key="token-endpoint"
                      label={gt`Token endpoint`}
                      value={draft.oauth.tokenEndpoint}
                      keyboard="url"
                      disabled={saving}
                      placeholder="https://"
                      onChangeText={(tokenEndpoint) => updateOauth({ tokenEndpoint })}
                    />,
                  ]
                : null}
            </ListSection>
          </View>
        ) : null}
      </FormScrollView>
    </Sheet>
  );
}

function FormScrollView({
  ref,
  children,
}: {
  readonly ref?: Ref<ScrollViewInstance>;
  readonly children: ReactNode;
}) {
  const paddingBottom = useSheetContentBottomInset();
  return (
    <ScrollView
      ref={ref}
      className="flex-1 bg-sheet-solid"
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      // Lets the first section scroll clear of the bar.
      scrollToOverflowEnabled
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom }}
      keyboardShouldPersistTaps="handled"
    >
      {children}
    </ScrollView>
  );
}

function VariablePage(props: {
  readonly variable: McpVariableDraft;
  readonly http: boolean;
  readonly problem: string | undefined;
  readonly onChange: (patch: Partial<McpVariableDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { variable, http } = props;
  const saved = keepsSavedValue(variable);
  return (
    <FormScrollView>
      <ListSection separated problem={props.problem} footer={m(VARIABLE_REFERENCE_HINT)}>
        <ListInputRow
          label={gt`Name`}
          accessibilityLabel={http ? gt`Header name` : gt`Variable name`}
          value={variable.name}
          keyboard="verbatim"
          // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
          placeholder={http ? "Authorization" : "API_KEY"}
          onChangeText={(name) => props.onChange({ name })}
        />
        <ListInputRow
          label={gt`Value`}
          accessibilityLabel={
            http
              ? gt`Value of header ${{ name: variable.name }}`
              : gt`Value of ${{ name: variable.name }}`
          }
          value={variable.value}
          keyboard="verbatim"
          secret={variable.sensitive}
          stored={saved}
          onChangeText={(value) => props.onChange({ value })}
        />
        <ListToggleRow
          label={gt`Secret`}
          value={variable.sensitive}
          // A saved secret becomes plain text only once its value is typed again.
          disabled={saved}
          onValueChange={(sensitive) => props.onChange({ sensitive })}
        />
      </ListSection>
      <ListSection>
        <ListActionRow
          icon="trash"
          tone="danger"
          label={http ? gt`Remove header` : gt`Remove variable`}
          onPress={props.onRemove}
        />
      </ListSection>
    </FormScrollView>
  );
}
