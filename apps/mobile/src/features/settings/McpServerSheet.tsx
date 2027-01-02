import {
  draftProblem,
  draftProblemCopy,
  draftProblemSection,
  EVERY_AGENT_NOTE,
  isBlankVariable,
  keepsSavedValue,
  newVariableDraft,
  PROJECT_AGENTS_NOTE,
  serverDraftChanged,
  takenServerNames,
  VARIABLE_REFERENCE_HINT,
  STARTUP_HINT,
  STARTUP_LABEL,
  transportHasStoredSecrets,
  type McpServerDraft,
  type McpServerFormMode,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import {
  environmentFormChoice,
  environmentFormFixedNote,
  environmentFormProblem,
  settleFormSave,
  startFormSave,
  toggleFormEnvironment,
} from "@t3tools/client-runtime/environment-form";
import {
  saveServerDraftTo,
  toolFormDraft,
  toolFormTargets,
  toolNames,
  sameServerDraft,
  type ToolFormChoice,
} from "@t3tools/client-runtime/tools-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { type SheetFormHandle, SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { ArgumentsSection } from "./ArgumentsSection";
import { toolCommands, useAllToolsEnvironments } from "./tools";

type FormSection = ReturnType<typeof draftProblemSection> | "environments";

export interface McpServerForm {
  readonly mode: McpServerFormMode;
  /** The environments it saves to until the user picks others. An edit stays within them. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

/** Adds, edits or imports an MCP server on the chosen environments. */
export function McpServerSheet(props: {
  readonly form: McpServerForm;
  /** After a server was added everywhere it was meant to go. */
  readonly onAdded: (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { mode, environmentIds } = props.form;
  const environments = useAllToolsEnvironments();
  const [choice, setChoice] = useState<ToolFormChoice>(() => environmentFormChoice(environmentIds));
  const [opened] = useState(() => toolFormDraft(mode, environments, environmentIds));
  const [draft, setDraft] = useState(opened);
  const saving = choice.saving.size > 0;
  const targets = toolFormTargets(mode, environments, environmentIds, draft, choice);
  const { listed, chosen, waiting, canSetStartup, fixed } = targets;
  const fixedNote = environmentFormFixedNote(targets);
  const [attempted, setAttempted] = useState(false);
  const environmentProblem = environmentFormProblem(targets, attempted && !saving, m);
  const taken = takenServerNames(mode, toolNames(chosen));
  // Another client or an agent can remove the server while this is open, and saving would add it
  // back. Once gone it stays gone, so a replacement with the same name is never overwritten.
  const [removed, setRemoved] = useState(false);
  if (!removed && targets.removed) setRemoved(true);
  const problem = attempted ? draftProblem(draft, taken) : undefined;
  const [variableId, setVariableId] = useState<number | null>(null);
  const variable = draft.variables.find(({ id }) => id === variableId);
  const scroll = useRef<SheetFormHandle | null>(null);
  const sectionTops = useRef(new Map<FormSection, number>());
  const showSection = (section: FormSection) =>
    scroll.current?.scrollToSection(sectionTops.current.get(section) ?? 0);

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

  // The sheet leaves first: what follows may present another, which iOS drops until this is gone.
  const [finished, finish] = useState<ReadonlySet<EnvironmentId> | null>(null);
  const [discarded, setDiscarded] = useState(false);
  const closed = () => {
    props.onClose();
    if (finished !== null && mode.kind !== "edit") {
      props.onAdded(draft.name.trim(), [...finished]);
    }
  };
  // A save whose reply was lost completes when its environment reconnects and reports the server.
  if (finished === null && targets.complete && targets.landed) finish(targets.reached);

  const submit = async () => {
    setAttempted(true);
    Keyboard.dismiss();
    if (saving || removed || finished !== null) return;
    if (targets.complete) {
      finish(targets.reached);
      return;
    }
    const environmentSection = listed.length > 1 ? "environments" : "server";
    if (chosen.length === 0) {
      showSection(environmentSection);
      return;
    }
    const found = draftProblem(draft, taken);
    if (found !== undefined) {
      showSection(draftProblemSection(found));
      return;
    }
    setChoice(startFormSave(choice, chosen));
    const outcome = await saveServerDraftTo(chosen, mode, draft, toolCommands, (id) =>
      appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)),
    );
    const next = settleFormSave(choice, draft, targets.reached, outcome, sameServerDraft);
    if (outcome.failed.length === 0 && waiting.length === 0) {
      finish(next.saved);
      return;
    }
    setChoice(next);
    showSection(environmentSection);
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
      open={finished === null && !discarded}
      dismissDisabled={saving && finished === null}
      onCloseRequest={
        finished === null && !discarded && serverDraftChanged(opened, draft) && !targets.complete
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setDiscarded(true),
                },
              ])
          : undefined
      }
      confirm={{
        label: mode.kind === "edit" ? gt`Save` : gt`Add server`,
        disabled: removed || (chosen.length === 0 && waiting.length > 0),
        loading: saving,
        onPress: () => void submit(),
      }}
      pages={
        variable === undefined
          ? []
          : [
              {
                key: "variable",
                title: http ? gt`Header` : gt`Environment variable`,
                onBack: () => leaveVariable(variable.id),
                children: (
                  <VariablePage
                    variable={variable}
                    http={http}
                    fixed={fixed}
                    fixedNote={
                      fixed ? (fixedNote === null ? environmentProblem : m(fixedNote)) : undefined
                    }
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
              },
            ]
      }
      onClose={closed}
    >
      <SheetFormScrollView ref={scroll}>
        {mode.kind === "add" ? (
          <ListSection title={gt`How T3 Code reaches it`} separated>
            <ListChoiceRow
              label={gt`Command`}
              selected={!http}
              disabled={fixed}
              onPress={() => update({ kind: "stdio" })}
            />
            <ListChoiceRow
              label={gt`URL`}
              selected={http}
              disabled={fixed}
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
                : (problemIn("server") ?? (listed.length > 1 ? undefined : environmentProblem))
            }
            footer={[
              mode.kind === "import"
                ? gt`Every agent gets it from T3 Code. The agent's own config stays as it is.`
                : listed.length > 1
                  ? gt`Every agent on the environments you choose gets it.`
                  : m(
                      mode.kind === "edit" && mode.projectId
                        ? PROJECT_AGENTS_NOTE
                        : EVERY_AGENT_NOTE,
                    ),
              ...(mode.kind === "copy" && transportHasStoredSecrets(mode.transport)
                ? [
                    gt`Secrets stay on the environment that has them, so enter them again for this one.`,
                  ]
                : []),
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
              disabled={fixed || mode.kind === "edit"}
              onChangeText={(name) => update({ name })}
            />
            {http ? (
              <ListInputRow
                key="url"
                label={gt`URL`}
                value={draft.url}
                keyboard="url"
                disabled={fixed}
                placeholder="https://"
                onChangeText={(url) => update({ url })}
              />
            ) : (
              <ListInputRow
                key="command"
                label={gt`Command`}
                value={draft.command}
                keyboard="verbatim"
                disabled={fixed}
                placeholder="npx"
                onChangeText={(command) => update({ command })}
              />
            )}
          </ListSection>
        </View>
        {listed.length > 1 ? (
          <View
            onLayout={({ nativeEvent }) => {
              sectionTops.current.set("environments", nativeEvent.layout.y);
            }}
          >
            <ListSection
              title={gt`Environments`}
              separated
              problem={environmentProblem}
              {...(fixedNote === null ? {} : { footer: m(fixedNote) })}
            >
              {listed.map(({ environment, picked, saved, blocked }) => (
                <ListChoiceRow
                  key={environment.environmentId}
                  multiple
                  label={environment.label}
                  leading={
                    <EnvironmentMachineSymbol
                      kind={environment.machine}
                      size={22}
                      tintColorClassName="accent-icon-muted"
                    />
                  }
                  {...(saved
                    ? {
                        description: gt({
                          context: "an environment a form was saved on",
                        })`Saved`,
                      }
                    : blocked === null
                      ? {}
                      : { description: m(blocked), dimmed: true })}
                  selected={saved || picked}
                  disabled={saving || saved}
                  onPress={() =>
                    setChoice(toggleFormEnvironment(choice, environment.environmentId))
                  }
                />
              ))}
            </ListSection>
          </View>
        ) : null}
        {http ? null : (
          <ArgumentsSection
            rows={draft.args}
            locked={fixed}
            onChange={(args) => update({ args })}
          />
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
                disabled={fixed}
                onPress={() => setVariableId(entry.id)}
              />
            ))}
            <ListActionRow
              icon="plus"
              label={http ? gt`Add header` : gt`Add variable`}
              disabled={fixed}
              onPress={() => {
                const added = newVariableDraft();
                update({ variables: [...draft.variables, added] });
                setVariableId(added.id);
              }}
            />
          </ListSection>
        </View>
        {http ? null : (
          <ListSection footer={m(STARTUP_HINT)}>
            <ListToggleRow
              label={m(STARTUP_LABEL)}
              value={draft.eager}
              disabled={fixed || !canSetStartup}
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
                disabled={fixed}
                onPress={() => updateOauth({ manual: false })}
              />
              <ListChoiceRow
                label={gt`Manual`}
                selected={draft.oauth.manual}
                disabled={fixed}
                onPress={() => updateOauth({ manual: true })}
              />
              {draft.oauth.manual
                ? [
                    <ListInputRow
                      key="client-id"
                      label={gt`Client ID`}
                      value={draft.oauth.clientId}
                      keyboard="verbatim"
                      disabled={fixed}
                      onChangeText={(clientId) => updateOauth({ clientId })}
                    />,
                    <ListInputRow
                      key="client-secret"
                      label={gt`Client secret`}
                      secret
                      stored={draft.oauth.secretSaved}
                      placeholder={draft.oauth.secretRequired ? "" : gt`Only if the client has one`}
                      value={draft.oauth.clientSecret}
                      saving={saving}
                      disabled={fixed}
                      onChangeText={(clientSecret) => updateOauth({ clientSecret })}
                    />,
                    <ListInputRow
                      key="issuer"
                      label={gt`Issuer`}
                      value={draft.oauth.issuer}
                      keyboard="url"
                      disabled={fixed}
                      placeholder="https://"
                      onChangeText={(issuer) => updateOauth({ issuer })}
                    />,
                    <ListInputRow
                      key="token-endpoint"
                      label={gt`Token endpoint`}
                      value={draft.oauth.tokenEndpoint}
                      keyboard="url"
                      disabled={fixed}
                      placeholder="https://"
                      onChangeText={(tokenEndpoint) => updateOauth({ tokenEndpoint })}
                    />,
                  ]
                : null}
            </ListSection>
          </View>
        ) : null}
      </SheetFormScrollView>
    </Sheet>
  );
}

function VariablePage(props: {
  readonly variable: McpVariableDraft;
  readonly http: boolean;
  /** The form's details can become fixed while this page is open. */
  readonly fixed: boolean;
  readonly fixedNote: string | undefined;
  readonly problem: string | undefined;
  readonly onChange: (patch: Partial<McpVariableDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { variable, http, fixed, fixedNote } = props;
  const saved = keepsSavedValue(variable);
  return (
    <SheetFormScrollView>
      <ListSection
        separated
        problem={props.problem}
        footer={fixedNote ?? m(VARIABLE_REFERENCE_HINT)}
      >
        <ListInputRow
          label={gt`Name`}
          accessibilityLabel={http ? gt`Header name` : gt`Variable name`}
          value={variable.name}
          keyboard="verbatim"
          disabled={fixed}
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
          disabled={fixed}
          stored={saved}
          onChangeText={(value) => props.onChange({ value })}
        />
        <ListToggleRow
          label={gt`Secret`}
          value={variable.sensitive}
          // A saved secret becomes plain text only once its value is typed again.
          disabled={saved || fixed}
          onValueChange={(sensitive) => props.onChange({ sensitive })}
        />
      </ListSection>
      <ListSection>
        <ListActionRow
          icon="trash"
          tone="danger"
          disabled={fixed}
          label={http ? gt`Remove header` : gt`Remove variable`}
          onPress={props.onRemove}
        />
      </ListSection>
    </SheetFormScrollView>
  );
}
