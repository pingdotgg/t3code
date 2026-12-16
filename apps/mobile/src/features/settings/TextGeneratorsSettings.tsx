import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  isManagedSettingPath,
  ProviderInstanceId,
  TextGeneratorConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { FormAction, FormActionRow } from "./components/FormActionRow";
import { SettingsAddButton } from "./components/SettingsAddButton";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";
import { useProviderDraftGuard, useRegisterProviderDraft } from "./ProviderDraftGuard";
import { useMessages } from "gt-react-native";

const presets = [
  { id: "openai", label: "OpenAI", kind: "openaiCompatible", url: "https://api.openai.com/v1" },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openaiCompatible",
    url: "https://openrouter.ai/api/v1",
  },
  { id: "anthropic", label: "Anthropic", kind: "anthropic", url: "https://api.anthropic.com/v1" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- resolved through useUiTranslation when rendered.
  { id: "custom", label: "Custom (OpenAI-compatible)", kind: "openaiCompatible", url: "" },
] as const;
const decode = Schema.decodeUnknownOption(TextGeneratorConfig);
type Saved = { id: string; config: TextGeneratorConfig };

export function TextGeneratorsSettings({
  environment,
  settings,
  providers,
  canManage,
}: {
  environment: SettingsTarget;
  settings: ServerSettings;
  providers: readonly ServerProvider[];
  canManage: boolean;
}) {
  const t = useUiTranslation();
  const permission = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environment.environmentId),
  );
  const policy = environment.serverConfig.managedPolicy;
  const locked = (id?: string) =>
    id === undefined
      ? policy?.lockedSettings.includes("textGenerators") === true
      : isManagedSettingPath(policy, `textGenerators.${id}`);
  const allowed = canManage && permission;
  const [editing, setEditing] = useState<Saved | "new" | null>(null);
  return (
    <>
      <SettingsSection
        title={t("Text generators")}
        trailing={
          allowed && !locked() ? (
            <SettingsAddButton
              accessibilityLabel={t("Add a text generator")}
              onPress={() => setEditing("new")}
            />
          ) : null
        }
      >
        {Object.entries(settings.textGenerators).map(([id, config]) => (
          <ListRow
            key={id}
            icon="bolt.circle"
            label={config.label ?? id}
            labelNumberOfLines={1}
            descriptionNumberOfLines={1}
            description={`${config.enabled ? t("On") : t("Off")} · ${config.model ?? config.baseUrl}`}
            disabled={!allowed || locked(id)}
            onPress={() => setEditing({ id, config })}
          />
        ))}
        {Object.keys(settings.textGenerators).length === 0 ? (
          <Text className="px-4 py-4 text-sm text-foreground-muted">
            {t("No text generators yet")}
          </Text>
        ) : null}
      </SettingsSection>
      {editing !== null ? (
        <Editor
          key={`${environment.environmentId}:${editing === "new" ? "new" : editing.id}`}
          environment={environment}
          settings={settings}
          providers={providers}
          editing={editing}
          allowed={allowed && !locked(editing === "new" ? undefined : editing.id)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  );
}

function Editor({
  environment,
  settings,
  providers,
  editing,
  allowed,
  onClose,
}: {
  environment: SettingsTarget;
  settings: ServerSettings;
  providers: readonly ServerProvider[];
  editing: Saved | "new";
  allowed: boolean;
  onClose: () => void;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const original = editing === "new" ? undefined : editing.config;
  const [preset, setPreset] = useState(
    () =>
      presets.find((p) => p.url === original?.baseUrl && p.kind === original.kind) ??
      (original ? presets[3] : presets[0]),
  );
  const [label, setLabel] = useState(original?.label ?? "");
  const [url, setUrl] = useState(original?.baseUrl ?? presets[0].url);
  const [kind, setKind] = useState<TextGeneratorConfig["kind"]>(
    original?.kind ?? "openaiCompatible",
  );
  const [key, setKey] = useState("");
  const [model, setModel] = useState(original?.model ?? "");
  const [enabled, setEnabled] = useState(original?.enabled ?? true);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState("");
  const [models, setModels] = useState<readonly { id: string; name: string }[]>([]);
  const [searched, setSearched] = useState(false);
  const discoveryVersion = useRef(0);
  const currentAccess = useRef({ allowed, canDiscover: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate in-flight discovery when the editor unmounts.
  useEffect(
    () => () => {
      discoveryVersion.current++;
    },
    [],
  );
  const invalidateModels = () => {
    discoveryVersion.current++;
    setModels([]);
    setSearched(false);
  };
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const discover = useAtomCommand(serverEnvironment.listTextGeneratorModels, {
    reportFailure: false,
  });
  const canDiscover = useAtomValue(
    serverEnvironment.listTextGeneratorModels.permissionAtom(environment.environmentId),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep in-flight commands synchronized with current permissions.
  useEffect(() => {
    currentAccess.current = { allowed, canDiscover };
  }, [allowed, canDiscover]);
  const taken = new Set([
    ...Object.keys(settings.textGenerators),
    ...Object.keys(settings.providerInstances),
    ...providers.map((p) => p.instanceId),
    ...providerClients.definitions.map((p) => p.driverKind),
  ]);
  let newId: string = preset.id;
  for (let n = 2; taken.has(newId); n++) newId = `${preset.id}-${n}`;
  const id = ProviderInstanceId.make(editing === "new" ? newId : editing.id);
  const candidate = {
    ...original,
    kind,
    label: label.trim() || undefined,
    baseUrl: url.trim(),
    model: model.trim() || undefined,
    apiKey: (key.trim() === "••••••" ? "" : key.trim()) || original?.apiKey || "",
    enabled,
  };
  const decoded = decode(candidate);
  const missingKey = editing === "new" && preset.id !== "custom" && !key.trim();
  const invalid = Option.isNone(decoded) || missingKey;
  const dirty =
    editing === "new"
      ? label !== "" ||
        url !== presets[0].url ||
        key !== "" ||
        model !== "" ||
        !enabled ||
        kind !== "openaiCompatible"
      : label !== (original?.label ?? "") ||
        url !== original?.baseUrl ||
        kind !== original?.kind ||
        key !== "" ||
        model !== (original?.model ?? "") ||
        enabled !== original?.enabled;
  const guard = useProviderDraftGuard();
  const scope = JSON.stringify(["text-generator", editing === "new" ? null : editing.id]);
  useRegisterProviderDraft(environment.environmentId, scope, { dirty, pending, discard: onClose });
  const requestClose = (close = onClose) => {
    if (busy.current) return;
    if (guard) return guard.run(close, environment.environmentId, scope);
    if (!dirty) return close();
    Dialog.confirm({
      title: t("Discard unsaved changes?"),
      cancelText: t("Keep editing"),
      confirmText: t("Discard changes"),
      destructive: true,
      onConfirm: close,
    });
  };
  const run = async (operation: "save" | "remove" | "discover") => {
    if (
      busy.current ||
      !currentAccess.current.allowed ||
      (operation === "discover" && !currentAccess.current.canDiscover)
    )
      return;
    if (operation !== "remove" && invalid) {
      setError(missingKey ? t("API key is required") : t("Invalid configuration"));
      return;
    }
    busy.current = true;
    setPending(true);
    setError("");
    if (operation === "discover" && Option.isSome(decoded)) {
      invalidateModels();
      const version = discoveryVersion.current;
      const { model: _model, ...config } = decoded.value;
      const result = await discover({
        environmentId: environment.environmentId,
        input: { id, config, refresh: true },
      });
      if (
        version === discoveryVersion.current &&
        currentAccess.current.allowed &&
        currentAccess.current.canDiscover
      ) {
        if (result._tag === "Success") {
          setModels(result.value.models);
          setSearched(true);
        } else setError(formatEnvironmentQueryError(result.cause, m));
      }
    } else if (operation !== "discover") {
      const result = await update({
        environmentId: environment.environmentId,
        input: { patch: { textGenerators: { [id]: operation === "remove" ? null : candidate } } },
      });
      if (result._tag === "Success") {
        busy.current = false;
        setPending(false);
        onClose();
        return;
      }
      setError(formatEnvironmentQueryError(result.cause, m));
    }
    busy.current = false;
    setPending(false);
  };
  const field = (title: string, value: string, change: (value: string) => void, secret = false) => (
    <TextInput
      accessibilityLabel={t(title)}
      value={value}
      onChangeText={change}
      editable={!pending && allowed}
      secureTextEntry={secret}
      autoCapitalize="none"
      autoCorrect={false}
      placeholder={t(secret && original?.apiKey ? "Stored credential" : title)}
      placeholderTextColorClassName="accent-foreground-muted"
      className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
    />
  );
  return (
    <Sheet
      title={t(editing === "new" ? "Add a text generator" : "Edit text generator")}
      onClose={onClose}
      onRequestClose={requestClose}
      dismissDisabled={pending}
      expanded
    >
      <KeyboardSheetBody>
        <ScreenScrollView
          className="flex-1"
          contentContainerClassName="gap-3 py-4"
          keyboardShouldPersistTaps="handled"
          contentInsetAdjustmentBehavior="never"
        >
          {field("Display name", label, setLabel)}
          <Menu
            actions={presets.map((p) => ({
              id: p.id,
              title: t(p.label),
              state: p.id === preset.id ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => {
              const p = presets.find((entry) => entry.id === nativeEvent.event);
              if (p && !pending && allowed) {
                setPreset(p);
                setKind(p.kind);
                setUrl(p.url);
                invalidateModels();
              }
            }}
          >
            <ControlPill
              label={t(preset.label)}
              variant="pill"
              disabled={pending || !allowed}
              autoHeight
              className="w-full"
            />
          </Menu>
          <TextInput
            accessibilityLabel={t("API base URL")}
            placeholder={t("API base URL")}
            placeholderTextColorClassName="accent-foreground-muted"
            value={url}
            onChangeText={(value) => {
              setUrl(value);
              invalidateModels();
            }}
            editable={!pending && allowed}
            autoCapitalize="none"
            autoCorrect={false}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
          />
          <TextInput
            accessibilityLabel={t("API Key")}
            placeholder={t(original?.apiKey ? "Stored credential" : "API Key")}
            placeholderTextColorClassName="accent-foreground-muted"
            value={key}
            onChangeText={(value) => {
              setKey(value);
              invalidateModels();
            }}
            editable={!pending && allowed}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
          />
          {field("Model ID", model, setModel)}
          <View className="flex-row flex-wrap gap-2">
            <ControlPill
              label={t("Find models")}
              variant="pill"
              disabled={pending || !allowed || !canDiscover}
              onPress={() => void run("discover")}
            />
            {models.length ? (
              <Menu
                actions={models.map((m) => ({ id: m.id, title: m.name }))}
                onPressAction={({ nativeEvent }) => {
                  if (
                    !busy.current &&
                    currentAccess.current.allowed &&
                    currentAccess.current.canDiscover
                  )
                    setModel(nativeEvent.event);
                }}
              >
                <ControlPill
                  label={t("Choose model")}
                  variant="pill"
                  disabled={pending || !allowed || !canDiscover}
                />
              </Menu>
            ) : null}
          </View>
          {searched && models.length === 0 ? <Text>{t("No models found")}</Text> : null}
          <ListToggleRow
            label={t("Enabled")}
            value={enabled}
            disabled={pending || !allowed}
            onValueChange={setEnabled}
          />
          {error ? (
            <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
              {error}
            </Text>
          ) : null}
          <View className="mt-3 gap-3">
            <FormActionRow>
              <FormAction>
                <Button
                  fullWidth
                  stretch
                  tone="secondary"
                  label={t("Cancel")}
                  disabled={pending}
                  onPress={() => requestClose()}
                />
              </FormAction>
              <FormAction>
                <Button
                  fullWidth
                  stretch
                  tone="primary"
                  label={t("Save")}
                  disabled={pending || !allowed}
                  onPress={() => void run("save")}
                />
              </FormAction>
            </FormActionRow>
            {editing !== "new" ? (
              <ControlPill
                label={t("Remove")}
                disabled={pending || !allowed}
                onPress={() =>
                  Dialog.confirm({
                    title: t("Remove {name}?", { name: label || id }),
                    message: t(
                      "Existing references will remain. Please select an available generator or model again.",
                    ),
                    cancelText: t("Cancel"),
                    confirmText: t("Remove"),
                    destructive: true,
                    onConfirm: () => void run("remove"),
                  })
                }
              />
            ) : null}
          </View>
        </ScreenScrollView>
      </KeyboardSheetBody>
    </Sheet>
  );
}
