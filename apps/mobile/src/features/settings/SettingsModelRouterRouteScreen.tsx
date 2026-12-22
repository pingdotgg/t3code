import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  applyModelTierEdit,
  MODEL_ROUTER_NOTICE_MESSAGES,
  MODEL_TIER_PROBLEM_MESSAGES,
  MODEL_TIER_STATE_MESSAGES,
  modelRouterNotice,
  modelTierDraftProblem,
  modelTierSetup,
  modelTierState,
  SUGGESTED_MODEL_TIERS,
} from "@t3tools/client-runtime/model-router-settings";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  findModelTier,
  isManagedSettingPath,
  MODEL_TIER_DESCRIPTION_MAX_LENGTH,
  MODEL_TIER_NAME_MAX_LENGTH,
  MODEL_TIERS_MAX_COUNT,
  type EnvironmentId,
  type ModelRouterPatch,
  type ModelTier,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { getMessages, T, useGT, useMessages, Var } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput as RNTextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  modelTierEditorAtom,
  modelTierEditorHasChanges,
  startModelTierEditor,
  updateModelTierDraft,
  type ModelTierEditor,
} from "./model-tier-editor";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

type ModelTierRoutes = {
  SettingsModelTier: undefined;
  SettingsModelTierModel: undefined;
};

/** Saves one router change and tells the user when it fails. Resolves to whether it was saved. */
function useSaveModelRouter(environmentId: EnvironmentId) {
  const gt = useGT();
  const save = useAtomCommand(serverEnvironment.updateSettings, {
    label: "model router update",
    reportFailure: false,
  });
  return async (modelRouter: ModelRouterPatch): Promise<boolean> => {
    const result = await save({ environmentId, input: { patch: { modelRouter } } });
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not save the model router`,
        atomCommandFailureMessage(result, await getMessages()),
      );
    }
    return false;
  };
}

export function SettingsModelRouterRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  return (
    <SettingsScreen title={gt`Model router`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Use the filter above to select a connected environment.`}
          </Text>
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
              <Text key={target.environmentId} className="px-2 text-base text-foreground-muted">
                <T>
                  Update T3 Code on <Var>{target.label}</Var> to use the model router.
                </T>
              </Text>
            ),
          )
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function EnvironmentModelRouter({
  target,
  labelled,
  projectScoped,
}: {
  readonly target: SettingsTarget;
  readonly labelled: boolean;
  readonly projectScoped: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<ModelTierRoutes>>();
  const { environmentId, serverConfig } = target;
  const providers = useEnvironmentServerConfig(environmentId)?.providers ?? [];
  const router = serverConfig.settings.modelRouter;
  const policy = serverConfig.managedPolicy;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const save = useSaveModelRouter(environmentId);
  const lockReason =
    policy !== undefined && isManagedSettingPath(policy, "modelRouter")
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : !canWrite
        ? gt`This connection lacks permission to change settings on the selected environment.`
        : projectScoped
          ? gt`Environment-wide setting. Select All projects to change it.`
          : undefined;
  const notice = modelRouterNotice(router);
  const full = router.tiers.length >= MODEL_TIERS_MAX_COUNT;
  const titled = (title: string) =>
    labelled ? gt`${{ title }} · ${{ label: target.label }}` : title;
  const edit = (tier: ModelTier | null) => {
    startModelTierEditor(environmentId, tier);
    navigation.navigate("SettingsModelTier");
  };

  return (
    <>
      <SettingsSection
        {...(labelled ? { title: target.label } : {})}
        footer={[
          gt`When an agent starts a subagent, it is asked to pick the tier that fits the work. The subagent then runs on that tier's provider and model.`,
          ...(notice ? [m(MODEL_ROUTER_NOTICE_MESSAGES[notice])] : []),
          ...(lockReason === undefined ? [] : [lockReason]),
        ].join("\n\n")}
      >
        <SettingsSwitchRow
          label={gt`Use model tiers for subagents`}
          value={router.enabled}
          disabled={lockReason !== undefined}
          onValueChange={(enabled) => void save({ enabled })}
        />
      </SettingsSection>
      <SettingsSection
        title={titled(gt`Model tiers`)}
        footer={
          full
            ? m(MODEL_TIER_PROBLEM_MESSAGES["too-many-tiers"])
            : gt`Agents choose a tier by its description.`
        }
      >
        {router.tiers.length === 0 ? (
          <Text className="p-4 text-base text-foreground-muted">
            {gt`No tiers yet. Add your own, or start from a suggested set and choose a model for each.`}
          </Text>
        ) : (
          router.tiers.map((tier) => {
            const state = modelTierState(tier, {
              settings: serverConfig.settings,
              providers,
              managedPolicy: policy,
            });
            const setup =
              tier.modelSelection === null ? null : modelTierSetup(tier.modelSelection, providers);
            return (
              <ListRow
                key={tier.name}
                label={tier.name}
                description={tier.description}
                disabled={lockReason !== undefined}
                meta={
                  <View className="gap-1">
                    {setup ? (
                      <Text textRole="footnote" className="text-foreground">
                        {[setup.provider, setup.model, ...setup.options].join(" · ")}
                      </Text>
                    ) : null}
                    {state === "ready" ? null : (
                      <Text textRole="footnote" className="text-danger-foreground">
                        {m(MODEL_TIER_STATE_MESSAGES[state])}
                      </Text>
                    )}
                  </View>
                }
                onPress={() => edit(tier)}
              />
            );
          })
        )}
      </SettingsSection>
      <View className="gap-3">
        <Button
          label={gt`Add tier`}
          fullWidth
          disabled={full || lockReason !== undefined}
          onPress={() => edit(null)}
        />
        {router.tiers.length === 0 ? (
          <Button
            label={gt`Add suggested tiers`}
            tone="text"
            fullWidth
            disabled={lockReason !== undefined}
            onPress={() => void save({ tiers: SUGGESTED_MODEL_TIERS })}
          />
        ) : null}
      </View>
    </>
  );
}

function MissingTierDraft() {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Model tier`}>
      <Text className="p-5 text-base text-foreground-muted">
        <T>Open a tier from Model router first.</T>
      </Text>
    </SettingsScreen>
  );
}

export function SettingsModelTierRouteScreen() {
  const editor = useAtomValue(modelTierEditorAtom);
  return editor ? <ModelTierForm editor={editor} /> : <MissingTierDraft />;
}

function ModelTierForm({ editor }: { readonly editor: ModelTierEditor }) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NativeStackNavigationProp<ModelTierRoutes>>();
  const { environmentId, saved, draft } = editor;
  const config = useEnvironmentServerConfig(environmentId);
  const tiers = config?.settings.modelRouter.tiers;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const save = useSaveModelRouter(environmentId);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const leaving = useRef(false);
  const gone =
    !saving &&
    saved !== null &&
    tiers !== undefined &&
    findModelTier(tiers, saved.name) === undefined;
  const problem = attempted && tiers ? modelTierDraftProblem(draft, tiers, saved?.name) : undefined;
  const preventRemove = saving || modelTierEditorHasChanges(editor);
  usePreventRemove(preventRemove, ({ data }) => {
    if (leaving.current) {
      navigation.dispatch(data.action);
      return;
    }
    if (saving) return;
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });

  const commit = async (edit: Parameters<typeof applyModelTierEdit>[1]) => {
    if (!config || !tiers) return;
    const result = applyModelTierEdit(tiers, edit, config.providers);
    if ("problem" in result) {
      if (result.problem === "too-many-tiers" || result.problem === "tier-gone") {
        Dialog.alert(
          gt`Could not save the model router`,
          m(MODEL_TIER_PROBLEM_MESSAGES[result.problem]),
        );
      }
      return;
    }
    setSaving(true);
    const done = await save({ tiers: result.tiers });
    setSaving(false);
    if (!done) return;
    leaving.current = true;
    if (navigation.isFocused()) navigation.goBack();
  };

  const state = config
    ? modelTierState(draft, {
        settings: config.settings,
        providers: config.providers,
        managedPolicy: config.managedPolicy,
      })
    : "ready";
  const setup =
    draft.modelSelection === null
      ? null
      : modelTierSetup(draft.modelSelection, config?.providers ?? []);

  return (
    <SettingsScreen
      title={saved === null ? gt`Add a tier` : gt`Edit tier`}
      // Native Back pops before removal guards; a bar action lets the guard run first.
      guardBack={preventRemove}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {gone ? (
          <Text className="px-1 text-base text-danger-foreground">
            {m(MODEL_TIER_PROBLEM_MESSAGES["tier-gone"])}
          </Text>
        ) : null}
        <SettingsSection
          footer={gt`Agents read the name and description to decide which subagents use this tier.`}
        >
          <TierField
            label={gt`Name`}
            value={draft.name}
            placeholder={gt`quick-fixes`}
            maxLength={MODEL_TIER_NAME_MAX_LENGTH}
            disabled={saving}
            problem={problem?.startsWith("name") ? m(MODEL_TIER_PROBLEM_MESSAGES[problem]) : null}
            onChange={(name) => updateModelTierDraft((current) => ({ ...current, name }))}
          />
          <TierField
            label={gt`When to use it`}
            value={draft.description}
            placeholder={gt`Renames, formatting, lint fixes, and quick lookups.`}
            maxLength={MODEL_TIER_DESCRIPTION_MAX_LENGTH}
            multiline
            disabled={saving}
            problem={
              problem?.startsWith("description") ? m(MODEL_TIER_PROBLEM_MESSAGES[problem]) : null
            }
            onChange={(description) =>
              updateModelTierDraft((current) => ({ ...current, description }))
            }
          />
        </SettingsSection>
        <SettingsSection
          {...(state === "ready" ? {} : { footer: m(MODEL_TIER_STATE_MESSAGES[state]) })}
        >
          <ListRow
            label={gt`Model`}
            description={
              setup
                ? [setup.provider, setup.model, ...setup.options].join(" · ")
                : gt`Choose a model`
            }
            disabled={saving || !config}
            onPress={() => navigation.navigate("SettingsModelTierModel")}
          />
        </SettingsSection>
        <Button
          tone="primary"
          fullWidth
          loading={saving}
          disabled={!canWrite || !config || gone}
          label={saved === null ? gt`Add tier` : gt`Save changes`}
          onPress={() => {
            setAttempted(true);
            void commit(
              saved === null
                ? { kind: "add", tier: draft }
                : { kind: "replace", name: saved.name, tier: draft },
            );
          }}
        />
        {saved === null ? null : (
          <Button
            tone="danger"
            fullWidth
            disabled={!canWrite || !config || gone || saving}
            label={gt`Delete tier`}
            onPress={() =>
              void Dialog.confirm({
                title: gt`Delete ${{ tier: saved.name }}?`,
                message: gt`Agents can no longer pick this tier. Subagents already running are not affected.`,
                confirmText: gt`Delete`,
                destructive: true,
                onConfirm: () => void commit({ kind: "remove", name: saved.name }),
              })
            }
          />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function TierField(props: {
  readonly label: string;
  readonly value: string;
  readonly placeholder: string;
  readonly maxLength: number;
  readonly multiline?: boolean;
  readonly disabled: boolean;
  readonly problem: string | null;
  readonly onChange: (value: string) => void;
}) {
  return (
    <View className="gap-2 px-4 py-3">
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <RNTextInput
        accessibilityLabel={props.label}
        value={props.value}
        readOnly={props.disabled}
        maxLength={props.maxLength}
        multiline={props.multiline === true}
        autoCapitalize={props.multiline ? "sentences" : "none"}
        onChangeText={props.onChange}
        textAlignVertical={props.multiline ? "top" : "center"}
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        className="min-h-8 font-sans text-base text-foreground"
      />
      {props.problem === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {props.problem}
        </Text>
      )}
    </View>
  );
}

export function ModelTierModelPickerRouteScreen() {
  const navigation = useNavigation();
  const editor = useAtomValue(modelTierEditorAtom);
  const config = useEnvironmentServerConfig(editor?.environmentId ?? null);
  if (!editor) return <MissingTierDraft />;
  const selection = editor.draft.modelSelection;
  return (
    <ThreadSettingsPickerScreen
      environmentId={editor.environmentId}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(buildModelOptions(config, selection, undefined, null))}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => undefined}
      onSelectModel={(option) =>
        updateModelTierDraft((draft) => ({ ...draft, modelSelection: option.selection }))
      }
      onUpdateOptionSelections={(options) =>
        updateModelTierDraft((draft) =>
          draft.modelSelection === null
            ? draft
            : {
                ...draft,
                modelSelection: createModelSelection(
                  draft.modelSelection.instanceId,
                  draft.modelSelection.model,
                  options,
                ),
              },
        )
      }
      runtimeMode={null}
      onClose={() => navigation.goBack()}
    />
  );
}
