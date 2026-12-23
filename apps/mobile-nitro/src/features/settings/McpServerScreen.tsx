import { useAtomValue } from "@effect/atom-react";
import {
  draftProblemCopy,
  draftProblemSection,
  keepsSavedValue,
  newVariableDraft,
  STARTUP_HINT,
  STARTUP_LABEL,
  VARIABLE_REFERENCE_HINT,
  type McpServerDraft,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import { mcpStartupChoice } from "@t3tools/client-runtime/tools-settings";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SheetDismissNavigation } from "../../navigation/createSheetStackNavigator.tsx";
import type { SettingsRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, useRouteDiscardGuard } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, FieldRow, SettingsPage, ToggleRow } from "./controls.tsx";
import {
  closeMcpServerEditor,
  dropBlankVariable,
  editorProblem,
  mcpServerEditorAtom,
  patchMcpServerEditor,
  saveMcpServerEditor,
  updateMcpServerDraft,
} from "./mcpServerEditor.ts";

type Editor = NonNullable<ReturnType<typeof useMcpServerEditor>>;
type FormSection = ReturnType<typeof draftProblemSection>;

const useMcpServerEditor = () => useAtomValue(mcpServerEditorAtom);

const useServerNames = (editor: Editor) =>
  Object.keys(
    useAtomValue(serverEnvironment.settingsValueAtom(editor.environmentId))?.mcpServers ?? {},
  );

// UIKit can't present the sign-in sheet while this one slides away.
const SHEET_CLOSE_MS = 600;

/** apps/mobile's McpServerSheet: adds, edits or imports one of an environment's MCP servers. */
export function McpServerScreen() {
  const editor = useMcpServerEditor();
  return editor === null ? <SettingsPage>{null}</SettingsPage> : <McpServerForm editor={editor} />;
}

function McpServerForm({ editor }: { readonly editor: Editor }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes> & SheetDismissNavigation>();
  const { id, mode, draft, saving } = editor;
  const names = useServerNames(editor);
  const startup = mcpStartupChoice(
    useAtomValue(serverEnvironment.configValueAtom(editor.environmentId))?.managedPolicy,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [scrollTo, setScrollTo] = useState<{ readonly key: FormSection } | null>(null);
  // Another client or an agent can remove the server while this is open, and saving would add it
  // back. Once gone it stays gone, so a replacement with the same name is never overwritten.
  const [removed, setRemoved] = useState(false);
  if (!removed && mode.kind === "edit" && !names.includes(mode.name)) setRemoved(true);
  const problem = editor.attempted ? editorProblem(editor, names) : undefined;
  useEffect(() => () => closeMcpServerEditor(id), [id]);
  useRouteDiscardGuard(navigation, editor.edited);

  const update = (patch: Partial<McpServerDraft>) => updateMcpServerDraft(id, () => patch);
  const updateOauth = (patch: Partial<McpServerDraft["oauth"]>) =>
    updateMcpServerDraft(id, ({ oauth }) => ({ oauth: { ...oauth, ...patch } }));

  const submit = async () => {
    dismissKeyboard();
    if (saving || removed) return;
    const found = editorProblem(editor, names);
    if (found !== undefined) {
      patchMcpServerEditor(id, { attempted: true });
      setScrollTo({ key: draftProblemSection(found) });
      return;
    }
    patchMcpServerEditor(id, { attempted: true, saving: true });
    setFailure(null);
    const { name, config, result } = await saveMcpServerEditor(editor);
    if (result?._tag === "Success") {
      const open = navigation.isFocused();
      if (open) navigation.goBack();
      if (mode.kind !== "edit") {
        setTimeout(() => editor.onAdded(name, config), open ? SHEET_CLOSE_MS : 0);
      }
      return;
    }
    patchMcpServerEditor(id, { saving: false });
    if (result === null) setRemoved(true);
    else setFailure(formatQueryError(result.cause, mNow));
    setScrollTo({ key: "server" });
  };

  const http = draft.kind === "http";
  const problemIn = (section: FormSection) =>
    problem !== undefined && draftProblemSection(problem) === section
      ? m(draftProblemCopy(problem))
      : undefined;
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text:
            mode.kind === "add"
              ? m(msg("Add an MCP server"))
              : mode.kind === "edit"
                ? m(msg`Edit ${{ server: mode.name }}`)
                : m(msg`Add ${{ server: mode.name }} to T3 Code`),
        }}
        confirm={{
          label: mode.kind === "edit" ? m(msg("Save")) : m(msg("Add server")),
          disabled: removed,
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => void submit(),
        }}
      />
      <SettingsPage lazy scrollTo={scrollTo}>
        {mode.kind === "add" ? (
          <GroupedSection key="kind" title={m(msg("How T3 Code reaches it"))} separated>
            <ChoiceRow
              title={m(msg("Command"))}
              selected={!http}
              disabled={saving}
              onPress={() => update({ kind: "stdio" })}
            />
            <ChoiceRow
              title={m(msg("URL"))}
              selected={http}
              disabled={saving}
              onPress={() => update({ kind: "http" })}
            />
          </GroupedSection>
        ) : null}
        <GroupedSection
          key="server"
          separated
          problem={
            removed
              ? m(msg("This MCP server no longer exists."))
              : (problemIn("server") ?? failure ?? undefined)
          }
          footer={[
            mode.kind === "import"
              ? m(msg("Every agent gets it from T3 Code. The agent's own config stays as it is."))
              : m(msg("Every agent in this environment gets it.")),
            ...(mode.kind === "import" && mode.server.dropped.length > 0
              ? [
                  m(
                    msg`T3 Code doesn't keep these settings: ${{ settings: mode.server.dropped.join(", ") }}.`,
                  ),
                ]
              : []),
          ].join("\n")}
        >
          <FieldRow
            label={m(msg("Name"))}
            defaultValue={draft.name}
            verbatim
            placeholder="my-server"
            disabled={saving || mode.kind === "edit"}
            onChange={(name) => update({ name })}
          />
          {http ? (
            <FieldRow
              key="url"
              label={m(msg("URL"))}
              defaultValue={draft.url}
              verbatim
              disabled={saving}
              placeholder="https://"
              onChange={(url) => update({ url })}
            />
          ) : (
            <FieldRow
              key="command"
              label={m(msg("Command"))}
              defaultValue={draft.command}
              verbatim
              disabled={saving}
              placeholder="npx"
              onChange={(command) => update({ command })}
            />
          )}
        </GroupedSection>
        {http ? null : (
          <GroupedSection
            key="arguments"
            title={m(msg("Arguments"))}
            footer={m(msg("One per line"))}
          >
            <FieldRow
              defaultValue={draft.args}
              verbatim
              disabled={saving}
              multiline
              onChange={(args) => update({ args })}
            />
          </GroupedSection>
        )}
        <GroupedSection
          key="variables"
          title={http ? m(msg("Headers")) : m(msg("Environment variables"))}
          separated
          problem={problemIn("variables")}
          footer={m(VARIABLE_REFERENCE_HINT)}
        >
          {draft.variables.map((entry) => (
            <GroupedRow
              key={entry.id}
              title={entry.name.trim() || m(msg("Unnamed"))}
              detail={entry.sensitive ? m(msg("Secret")) : entry.value}
              chevron
              disabled={saving}
              {...(problem?.field === "variable" && problem.id === entry.id
                ? { tint: theme.danger }
                : {})}
              onPress={() => navigation.push("McpServerVariable", { variableId: entry.id })}
            />
          ))}
          <ActionRow
            icon="plus"
            title={http ? m(msg("Add header")) : m(msg("Add variable"))}
            disabled={saving}
            onPress={() => {
              const added = newVariableDraft();
              updateMcpServerDraft(id, ({ variables }) => ({ variables: [...variables, added] }));
              navigation.push("McpServerVariable", { variableId: added.id });
            }}
          />
        </GroupedSection>
        {http || startup === null ? null : (
          <GroupedSection key="startup" footer={m(STARTUP_HINT)}>
            <ToggleRow
              title={m(STARTUP_LABEL)}
              value={draft.eager}
              disabled={saving || startup === "locked"}
              onChange={(eager) => update({ eager })}
            />
          </GroupedSection>
        )}
        {http ? (
          <GroupedSection
            key="client"
            title={m(msg("Client registration"))}
            separated
            problem={problemIn("client")}
            footer={
              draft.oauth.manual
                ? [
                    m(
                      msg(
                        "Use a client you registered with the server, for servers such as Google's that don't let T3 Code register one.",
                      ),
                    ),
                    m(
                      msg(
                        "Set the issuer only if it isn't the server itself, and the token endpoint only if it isn't on the issuer's address.",
                      ),
                    ),
                  ].join("\n")
                : m(
                    msg(
                      "T3 Code registers a client itself when the server signs in with OAuth and allows it.",
                    ),
                  )
            }
          >
            <ChoiceRow
              title={m(msg("Automatic"))}
              selected={!draft.oauth.manual}
              disabled={saving}
              onPress={() => updateOauth({ manual: false })}
            />
            <ChoiceRow
              title={m(msg("Manual"))}
              selected={draft.oauth.manual}
              disabled={saving}
              onPress={() => updateOauth({ manual: true })}
            />
            {draft.oauth.manual
              ? [
                  <FieldRow
                    key="client-id"
                    label={m(msg("Client ID"))}
                    defaultValue={draft.oauth.clientId}
                    verbatim
                    disabled={saving}
                    onChange={(clientId) => updateOauth({ clientId })}
                  />,
                  <FieldRow
                    key="client-secret"
                    label={m(msg("Client secret"))}
                    secret
                    stored={draft.oauth.secretSaved}
                    placeholder={m(msg("Only if the client has one"))}
                    defaultValue={draft.oauth.clientSecret}
                    disabled={saving}
                    onChange={(clientSecret) => updateOauth({ clientSecret })}
                  />,
                  <FieldRow
                    key="issuer"
                    label={m(msg("Issuer"))}
                    defaultValue={draft.oauth.issuer}
                    verbatim
                    disabled={saving}
                    placeholder="https://"
                    onChange={(issuer) => updateOauth({ issuer })}
                  />,
                  <FieldRow
                    key="token-endpoint"
                    label={m(msg("Token endpoint"))}
                    defaultValue={draft.oauth.tokenEndpoint}
                    verbatim
                    disabled={saving}
                    placeholder="https://"
                    onChange={(tokenEndpoint) => updateOauth({ tokenEndpoint })}
                  />,
                ]
              : null}
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}

/** One environment variable or header, pushed inside the form's sheet; edits go to its draft. */
export function McpServerVariableScreen() {
  const { variableId } = useRoute().params as SettingsRoutes["McpServerVariable"];
  const editor = useMcpServerEditor();
  const current = editor?.draft.variables.find((entry) => entry.id === variableId);
  // Keeps the page drawn while it slides away after Remove.
  const [last, setLast] = useState(current);
  if (current !== undefined && current !== last) setLast(current);
  const variable = current ?? last;
  return editor === null || variable === undefined ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <VariableForm editor={editor} variable={variable} />
  );
}

function VariableForm(props: { readonly editor: Editor; readonly variable: McpVariableDraft }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { editor, variable } = props;
  const names = useServerNames(editor);
  const http = editor.draft.kind === "http";
  const saved = keepsSavedValue(variable);
  const problem = editor.attempted ? editorProblem(editor, names) : undefined;
  const editorId = editor.id;
  const variableId = variable.id;
  useEffect(() => () => dropBlankVariable(editorId, variableId), [editorId, variableId]);
  const change = (patch: Partial<McpVariableDraft>) =>
    updateMcpServerDraft(editorId, ({ variables }) => ({
      variables: variables.map((entry) =>
        entry.id === variableId ? { ...entry, ...patch } : entry,
      ),
    }));
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: http ? m(msg("Header")) : m(msg("Environment variable")) }}
      />
      <SettingsPage lazy>
        <GroupedSection
          key="variable"
          separated
          problem={
            problem?.field === "variable" && problem.id === variableId
              ? m(draftProblemCopy(problem))
              : undefined
          }
          footer={m(VARIABLE_REFERENCE_HINT)}
        >
          <FieldRow
            label={m(msg("Name"))}
            defaultValue={variable.name}
            verbatim
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
            placeholder={http ? "Authorization" : "API_KEY"}
            onChange={(name) => change({ name })}
          />
          <FieldRow
            label={m(msg("Value"))}
            defaultValue={variable.value}
            verbatim
            secret={variable.sensitive}
            stored={saved}
            onChange={(value) => change({ value })}
          />
          <ToggleRow
            title={m(msg("Secret"))}
            value={variable.sensitive}
            // A saved secret becomes plain text only once its value is typed again.
            disabled={saved}
            onChange={(sensitive) => change({ sensitive })}
          />
        </GroupedSection>
        <GroupedSection key="remove">
          <ActionRow
            icon="trash"
            destructive
            title={http ? m(msg("Remove header")) : m(msg("Remove variable"))}
            onPress={() => {
              navigation.goBack();
              updateMcpServerDraft(editorId, ({ variables }) => ({
                variables: variables.filter((entry) => entry.id !== variableId),
              }));
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
