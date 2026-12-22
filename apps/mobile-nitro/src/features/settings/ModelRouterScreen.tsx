import { useAtomValue } from "@effect/atom-react";
import {
  applyModelTierEdit,
  MODEL_ROUTER_NOTICE_MESSAGES,
  MODEL_TIER_PROBLEM_MESSAGES,
  MODEL_TIER_STATE_MESSAGES,
  modelRouterNotice,
  modelTierDraftProblem,
  type ModelTierEdit,
  modelTierSetup,
  modelTierState,
  SUGGESTED_MODEL_TIERS,
} from "@t3tools/client-runtime/model-router-settings";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  findModelTier,
  isManagedSettingPath,
  type ModelRouterPatch,
  type ModelTier,
  MODEL_TIERS_MAX_COUNT,
  type ServerConfig,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import {
  ActionRow,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import {
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
import { Caption, FormField, ValueRow } from "./ScheduledTasksScreen.tsx";

const EMPTY_TIER: ModelTier = { name: "", description: "", modelSelection: null };

/** Saves one router change and tells the user when it fails. Resolves to whether it was saved. */
async function saveModelRouter(
  environmentId: EnvironmentId,
  modelRouter: ModelRouterPatch,
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch: { modelRouter } } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    void showAlert(
      mNow(msg("Could not save the model router")),
      atomCommandFailureMessage(result, mNow),
    );
  }
  return false;
}

export function ModelRouterScreen() {
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey } = useSettingsScopeFilter();
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Model router")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {selectedTargets.length === 0 ? (
          <Note>{m(msg("Use the filter above to select a connected environment."))}</Note>
        ) : (
          selectedTargets.map((target) =>
            target.serverConfig.environment.capabilities.modelRouter === true ? (
              <EnvironmentModelRouter
                key={target.environmentId}
                target={target}
                labelled={selectedTargets.length > 1}
                projectScoped={selectedProjectKey !== null}
              />
            ) : (
              <Note key={target.environmentId}>
                {m(msg`Update T3 Code on ${{ label: target.label }} to use the model router.`)}
              </Note>
            ),
          )
        )}
      </SettingsPage>
    </View>
  );
}

function EnvironmentModelRouter(props: {
  readonly target: SettingsTarget;
  readonly labelled: boolean;
  readonly projectScoped: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId, label, serverConfig } = props.target;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const router = serverConfig.settings.modelRouter;
  const policy = serverConfig.managedPolicy;
  const lockReason =
    policy !== undefined && isManagedSettingPath(policy, "modelRouter")
      ? m(msg`Managed by ${{ organization: policy.organization }}.`)
      : !canWrite
        ? m(msg("This connection lacks permission to change settings on the selected environment."))
        : props.projectScoped
          ? m(msg("Environment-wide setting. Select All projects to change it."))
          : undefined;
  const locked = lockReason !== undefined;
  const notice = modelRouterNotice(router);
  const full = router.tiers.length >= MODEL_TIERS_MAX_COUNT;
  const tiersTitle = m(msg("Model tiers"));
  const edit = (name: string | null) => navigation.push("ModelTier", { environmentId, name });
  // SettingsPage spaces only its own blocks, and this component is one block.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection
        {...(props.labelled ? { title: label } : {})}
        footer={[
          m(
            msg(
              "When an agent starts a subagent, it is asked to pick the tier that fits the work. The subagent then runs on that tier's provider and model.",
            ),
          ),
          ...(notice ? [m(MODEL_ROUTER_NOTICE_MESSAGES[notice])] : []),
          ...(lockReason === undefined ? [] : [lockReason]),
        ].join("\n\n")}
      >
        <ToggleRow
          title={m(msg("Use model tiers for subagents"))}
          value={router.enabled}
          disabled={locked}
          onChange={(enabled) => void saveModelRouter(environmentId, { enabled })}
        />
      </GroupedSection>
      <GroupedSection
        title={props.labelled ? m(msg`${{ title: tiersTitle }} · ${{ label }}`) : tiersTitle}
        footer={
          full
            ? m(MODEL_TIER_PROBLEM_MESSAGES["too-many-tiers"])
            : m(msg("Agents choose a tier by its description."))
        }
      >
        {router.tiers.length === 0 ? (
          <TextBlock
            lines={[
              m(
                msg(
                  "No tiers yet. Add your own, or start from a suggested set and choose a model for each.",
                ),
              ),
            ]}
          />
        ) : (
          router.tiers.map((tier) => (
            <TierRow
              key={tier.name}
              tier={tier}
              config={config}
              onPress={locked ? undefined : () => edit(tier.name)}
            />
          ))
        )}
      </GroupedSection>
      <GroupedSection>
        <ActionRow
          icon="plus"
          title={m(msg("Add tier"))}
          disabled={locked || full}
          onPress={() => edit(null)}
        />
        {router.tiers.length === 0 ? (
          <ActionRow
            icon="sparkles"
            title={m(msg("Add suggested tiers"))}
            disabled={locked}
            onPress={() => void saveModelRouter(environmentId, { tiers: SUGGESTED_MODEL_TIERS })}
          />
        ) : null}
      </GroupedSection>
    </View>
  );
}

function setupLabel(tier: ModelTier, config: ServerConfig | null): string | null {
  if (tier.modelSelection === null) return null;
  const setup = modelTierSetup(tier.modelSelection, config?.providers ?? []);
  return [setup.provider, setup.model, ...setup.options].join(" · ");
}

function tierStateMessage(tier: ModelTier, config: ServerConfig | null) {
  if (config === null) return null;
  const state = modelTierState(tier, config);
  return state === "ready" ? null : MODEL_TIER_STATE_MESSAGES[state];
}

function TierRow(props: {
  readonly tier: ModelTier;
  readonly config: ServerConfig | null;
  readonly onPress: (() => void) | undefined;
}) {
  const m = useMessages();
  const theme = useTheme();
  const setup = setupLabel(props.tier, props.config);
  const problem = tierStateMessage(props.tier, props.config);
  const content = (
    <View layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text
        fontSize={17}
        color={props.onPress === undefined ? theme.tertiary : theme.foreground}
        numberOfLines={0}
      >
        {props.tier.name}
      </Text>
      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
        {props.tier.description}
      </Text>
      {setup === null ? null : (
        <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
          {setup}
        </Text>
      )}
      {problem === null ? null : (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {m(problem)}
        </Text>
      )}
    </View>
  );
  return props.onPress === undefined ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

export function ModelTierScreen() {
  const m = useMessages();
  const { environmentId, name } = useRoute().params as SettingsRoutes["ModelTier"];
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  if (config === null) {
    return (
      <SettingsPage lazy>
        <Note tone="danger">
          {m(msg("This environment is disconnected. Reconnect before saving."))}
        </Note>
      </SettingsPage>
    );
  }
  return <ModelTierEditor environmentId={environmentId} name={name} config={config} />;
}

function ModelTierEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string | null;
  readonly config: ServerConfig;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId, name, config } = props;
  const { tiers } = config.settings.modelRouter;
  const [draft, setDraft] = useState<ModelTier>(
    () => (name === null ? undefined : findModelTier(tiers, name)) ?? EMPTY_TIER,
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const gone = !saving && name !== null && findModelTier(tiers, name) === undefined;
  const problem = attempted ? modelTierDraftProblem(draft, tiers, name ?? undefined) : undefined;
  const stateMessage = tierStateMessage(draft, config);
  const disabled = !canWrite || saving || gone;

  const commit = async (edit: ModelTierEdit) => {
    const result = applyModelTierEdit(tiers, edit, config.providers);
    if ("problem" in result) {
      if (result.problem === "too-many-tiers" || result.problem === "tier-gone") {
        void showAlert(
          m(msg("Could not save the model router")),
          m(MODEL_TIER_PROBLEM_MESSAGES[result.problem]),
        );
      }
      return;
    }
    setSaving(true);
    if (await saveModelRouter(environmentId, { tiers: result.tiers })) {
      navigation.goBack();
      return;
    }
    setSaving(false);
  };

  return (
    <SettingsPage lazy>
      {gone ? <Note tone="danger">{m(MODEL_TIER_PROBLEM_MESSAGES["tier-gone"])}</Note> : null}
      <GroupedSection
        footer={m(
          msg("Agents read the name and description to decide which subagents use this tier."),
        )}
      >
        <View>
          <FormField
            label={m(msg("Name"))}
            placeholder={m(msg("quick-fixes"))}
            defaultValue={draft.name}
            disabled={disabled}
            onChange={(next) => setDraft((current) => ({ ...current, name: next }))}
          />
          {problem?.startsWith("name") ? (
            <Caption tone="danger">{m(MODEL_TIER_PROBLEM_MESSAGES[problem])}</Caption>
          ) : null}
        </View>
        <View>
          <FormField
            label={m(msg("When to use it"))}
            placeholder={m(msg("Renames, formatting, lint fixes, and quick lookups."))}
            defaultValue={draft.description}
            multiline
            disabled={disabled}
            onChange={(description) => setDraft((current) => ({ ...current, description }))}
          />
          {problem?.startsWith("description") ? (
            <Caption tone="danger">{m(MODEL_TIER_PROBLEM_MESSAGES[problem])}</Caption>
          ) : null}
        </View>
      </GroupedSection>
      <GroupedSection {...(stateMessage === null ? {} : { footer: m(stateMessage) })}>
        <ValueRow
          label={m(msg("Model"))}
          value={setupLabel(draft, config) ?? m(msg("Choose a model"))}
          chevron="right"
          disabled={disabled}
          onPress={() =>
            openModelPickerForDraft({
              environmentId,
              projectId: null,
              selection: draft.modelSelection,
              runtimeMode: null,
              onSelectModel: (modelSelection) =>
                setDraft((current) => ({ ...current, modelSelection })),
            })
          }
        />
      </GroupedSection>
      <Button
        tone="primary"
        fullWidth
        label={
          saving ? m(msg("Saving…")) : name === null ? m(msg("Add tier")) : m(msg("Save changes"))
        }
        disabled={disabled}
        onPress={() => {
          setAttempted(true);
          void commit(
            name === null ? { kind: "add", tier: draft } : { kind: "replace", name, tier: draft },
          );
        }}
      />
      {name === null ? null : (
        <Button
          tone="danger"
          fullWidth
          label={m(msg("Delete tier"))}
          disabled={disabled}
          onPress={() =>
            void confirmAlert({
              title: m(msg`Delete ${{ tier: name }}?`),
              message: m(
                msg(
                  "Agents can no longer pick this tier. Subagents already running are not affected.",
                ),
              ),
              confirmTitle: m(msg("Delete")),
              destructive: true,
            }).then((confirmed) => (confirmed ? commit({ kind: "remove", name }) : undefined))
          }
        />
      )}
    </SettingsPage>
  );
}
