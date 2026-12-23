import { useAtomValue } from "@effect/atom-react";
import {
  draftProblemCopy,
  draftProblemSection,
  EVERY_AGENT_NOTE,
  keepsSavedValue,
  newVariableDraft,
  PROJECT_AGENTS_NOTE,
  STARTUP_HINT,
  STARTUP_LABEL,
  transportHasStoredSecrets,
  VARIABLE_REFERENCE_HINT,
  type McpServerDraft,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import {
  environmentFormFixedNote,
  environmentFormProblem,
  settleFormSave,
  startFormSave,
  toggleFormEnvironment,
} from "@t3tools/client-runtime/environment-form";
import { sameServerDraft } from "@t3tools/client-runtime/tools-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SheetDismissNavigation } from "../../navigation/createSheetStackNavigator.tsx";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, useRouteDiscardGuard } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, FieldRow, SettingsPage, ToggleRow } from "./controls.tsx";
import {
  closeMcpServerEditor,
  dropBlankVariable,
  editorTargets,
  mcpServerEditorAtom,
  patchMcpServerEditor,
  saveMcpServerEditor,
  updateMcpServerDraft,
} from "./mcpServerEditor.ts";
import { useAllToolsEnvironments } from "./tools.ts";

type Editor = NonNullable<ReturnType<typeof useMcpServerEditor>>;
type FormSection = ReturnType<typeof draftProblemSection> | "environments";

const useMcpServerEditor = () => useAtomValue(mcpServerEditorAtom);

// Lets this sheet slide away before a server's page is pushed under it. A sign-in sheet waits for
// the end of that by itself.
const SHEET_CLOSE_MS = 600;

/** apps/mobile's McpServerSheet: adds, edits or imports an MCP server on the chosen environments. */
export function McpServerScreen() {
  const editor = useMcpServerEditor();
  return editor === null ? <SettingsPage>{null}</SettingsPage> : <McpServerForm editor={editor} />;
}

function McpServerForm({ editor }: { readonly editor: Editor }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes> & SheetDismissNavigation>();
  const { id, mode, draft, choice } = editor;
  const saving = choice.saving.size > 0;
  const targets = editorTargets(editor, useAllToolsEnvironments());
  const { listed, chosen, waiting, startup, fixed } = targets;
  const fixedNote = environmentFormFixedNote(targets);
  const several = listed.length > 1;
  const environmentProblem = environmentFormProblem(targets, editor.attempted && !saving, m);
  const [scrollTo, setScrollTo] = useState<{ readonly key: FormSection } | null>(null);
  // Another client or an agent can remove the server while this is open, and saving would add it
  // back. Once gone it stays gone, so a replacement with the same name is never overwritten.
  const [removed, setRemoved] = useState(false);
  if (!removed && targets.removed) setRemoved(true);
  const problem = editor.attempted ? targets.problem : undefined;
  useEffect(() => () => closeMcpServerEditor(id), [id]);
  // Nothing is lost once every chosen environment has the server.
  useRouteDiscardGuard(navigation, editor.edited && !targets.complete);

  const update = (patch: Partial<McpServerDraft>) => updateMcpServerDraft(id, () => patch);
  const updateOauth = (patch: Partial<McpServerDraft["oauth"]>) =>
    updateMcpServerDraft(id, ({ oauth }) => ({ oauth: { ...oauth, ...patch } }));

  const finish = (reached: ReadonlySet<EnvironmentId>) => {
    const open = navigation.isFocused();
    if (open) navigation.goBack();
    if (mode.kind !== "edit") {
      setTimeout(() => editor.onAdded(draft.name.trim(), [...reached]), open ? SHEET_CLOSE_MS : 0);
    }
  };
  const finishLanded = useEffectEvent(() => {
    // With a variable's page over the form, the user closes it from there with the check mark.
    if (navigation.isFocused()) finish(targets.reached);
  });
  const landed = targets.complete && targets.landed;
  // A save whose reply was lost completes when its environment reconnects and reports the server.
  useEffect(() => {
    if (landed) finishLanded();
  }, [landed]);

  const submit = async () => {
    dismissKeyboard();
    if (saving || removed) return;
    if (targets.complete) {
      finish(targets.reached);
      return;
    }
    const environmentSection = several ? "environments" : "server";
    if (chosen.length === 0) {
      patchMcpServerEditor(id, { attempted: true });
      setScrollTo({ key: environmentSection });
      return;
    }
    if (targets.problem !== undefined) {
      patchMcpServerEditor(id, { attempted: true });
      setScrollTo({ key: draftProblemSection(targets.problem) });
      return;
    }
    patchMcpServerEditor(id, {
      attempted: true,
      choice: startFormSave(choice, chosen),
    });
    const outcome = await saveMcpServerEditor(editor, chosen);
    const next = settleFormSave(choice, draft, targets.reached, outcome, sameServerDraft);
    if (outcome.failed.length === 0 && waiting.length === 0) {
      finish(next.saved);
      return;
    }
    patchMcpServerEditor(id, { choice: next });
    setScrollTo({ key: environmentSection });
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
          disabled: removed || (chosen.length === 0 && waiting.length > 0),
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
              disabled={fixed}
              onPress={() => update({ kind: "stdio" })}
            />
            <ChoiceRow
              title={m(msg("URL"))}
              selected={http}
              disabled={fixed}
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
              : (problemIn("server") ?? (several ? undefined : environmentProblem))
          }
          footer={[
            mode.kind === "import"
              ? m(msg("Every agent gets it from T3 Code. The agent's own config stays as it is."))
              : several
                ? m(msg("Every agent on the environments you choose gets it."))
                : m(
                    mode.kind === "edit" && mode.projectId ? PROJECT_AGENTS_NOTE : EVERY_AGENT_NOTE,
                  ),
            ...(mode.kind === "copy" && transportHasStoredSecrets(mode.transport)
              ? [
                  m(
                    msg(
                      "Secrets stay on the environment that has them, so enter them again for this one.",
                    ),
                  ),
                ]
              : []),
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
            disabled={fixed || mode.kind === "edit"}
            onChange={(name) => update({ name })}
          />
          {http ? (
            <FieldRow
              key="url"
              label={m(msg("URL"))}
              defaultValue={draft.url}
              verbatim
              disabled={fixed}
              placeholder="https://"
              onChange={(url) => update({ url })}
            />
          ) : (
            <FieldRow
              key="command"
              label={m(msg("Command"))}
              defaultValue={draft.command}
              verbatim
              disabled={fixed}
              placeholder="npx"
              onChange={(command) => update({ command })}
            />
          )}
        </GroupedSection>
        {several ? (
          <GroupedSection
            key="environments"
            title={m(msg("Environments"))}
            separated
            problem={environmentProblem}
            {...(fixedNote === null ? {} : { footer: m(fixedNote) })}
          >
            {listed.map(({ environment: { environmentId, label }, picked, saved, blocked }) => (
              <ChoiceRow
                key={environmentId}
                title={label}
                {...(saved
                  ? {
                      description: m(msg({ context: "an environment a form was saved on" })`Saved`),
                    }
                  : blocked === null
                    ? {}
                    : { description: m(blocked), dimmed: true })}
                selected={saved || picked}
                disabled={saving || saved}
                onPress={() =>
                  patchMcpServerEditor(id, {
                    choice: toggleFormEnvironment(choice, environmentId),
                    edited: true,
                  })
                }
              />
            ))}
          </GroupedSection>
        ) : null}
        {http ? null : (
          <GroupedSection
            key="arguments"
            title={m(msg("Arguments"))}
            footer={m(msg("One per line"))}
          >
            <FieldRow
              defaultValue={draft.args}
              verbatim
              disabled={fixed}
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
              disabled={fixed}
              {...(problem?.field === "variable" && problem.id === entry.id
                ? { tint: theme.danger }
                : {})}
              onPress={() => navigation.push("McpServerVariable", { variableId: entry.id })}
            />
          ))}
          <ActionRow
            icon="plus"
            title={http ? m(msg("Add header")) : m(msg("Add variable"))}
            disabled={fixed}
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
              disabled={fixed || startup === "locked"}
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
              disabled={fixed}
              onPress={() => updateOauth({ manual: false })}
            />
            <ChoiceRow
              title={m(msg("Manual"))}
              selected={draft.oauth.manual}
              disabled={fixed}
              onPress={() => updateOauth({ manual: true })}
            />
            {draft.oauth.manual
              ? [
                  <FieldRow
                    key="client-id"
                    label={m(msg("Client ID"))}
                    defaultValue={draft.oauth.clientId}
                    verbatim
                    disabled={fixed}
                    onChange={(clientId) => updateOauth({ clientId })}
                  />,
                  <FieldRow
                    key="client-secret"
                    label={m(msg("Client secret"))}
                    secret
                    stored={draft.oauth.secretSaved}
                    placeholder={
                      draft.oauth.secretRequired ? "" : m(msg("Only if the client has one"))
                    }
                    defaultValue={draft.oauth.clientSecret}
                    disabled={fixed}
                    onChange={(clientSecret) => updateOauth({ clientSecret })}
                  />,
                  <FieldRow
                    key="issuer"
                    label={m(msg("Issuer"))}
                    defaultValue={draft.oauth.issuer}
                    verbatim
                    disabled={fixed}
                    placeholder="https://"
                    onChange={(issuer) => updateOauth({ issuer })}
                  />,
                  <FieldRow
                    key="token-endpoint"
                    label={m(msg("Token endpoint"))}
                    defaultValue={draft.oauth.tokenEndpoint}
                    verbatim
                    disabled={fixed}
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
  const targets = editorTargets(editor, useAllToolsEnvironments());
  // The form's details can become fixed while this page is open.
  const { fixed } = targets;
  const note = environmentFormFixedNote(targets);
  const fixedNote = !fixed
    ? undefined
    : note !== null
      ? m(note)
      : targets.complete
        ? m(msg({ context: "an environment a form was saved on" })`Saved`)
        : environmentFormProblem(targets, editor.attempted, m);
  const http = editor.draft.kind === "http";
  const saved = keepsSavedValue(variable);
  const problem = editor.attempted ? targets.problem : undefined;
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
          footer={fixedNote ?? m(VARIABLE_REFERENCE_HINT)}
        >
          <FieldRow
            label={m(msg("Name"))}
            defaultValue={variable.name}
            verbatim
            disabled={fixed}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
            placeholder={http ? "Authorization" : "API_KEY"}
            onChange={(name) => change({ name })}
          />
          <FieldRow
            label={m(msg("Value"))}
            defaultValue={variable.value}
            verbatim
            secret={variable.sensitive}
            disabled={fixed}
            stored={saved}
            onChange={(value) => change({ value })}
          />
          <ToggleRow
            title={m(msg("Secret"))}
            value={variable.sensitive}
            // A saved secret becomes plain text only once its value is typed again.
            disabled={saved || fixed}
            onChange={(sensitive) => change({ sensitive })}
          />
        </GroupedSection>
        <GroupedSection key="remove">
          <ActionRow
            icon="trash"
            destructive
            disabled={fixed}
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
