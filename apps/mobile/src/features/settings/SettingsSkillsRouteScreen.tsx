import { useRef, useState, type ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { Platform, Pressable, Switch, TextInput, View } from "react-native";
import {
  skillFailureMessage,
  type DiscoveredSkill,
  type EnvironmentId,
  type ManagedSkill,
  type SkillAction,
  type SkillCopySource,
  type SkillInspect,
  type SkillInspection,
  type SkillMutation,
  type SkillSnapshot,
  type SkillSource,
  type SkillUpdatePolicy,
} from "@t3tools/contracts";
import {
  skillPolicies,
  skillJobNames,
  skillFilters,
  skillLocationName,
  skillRows,
  skillGroups,
  skillSelection,
  skillTargetGroups,
  skillDefaultTargetIds,
  skillBindingTargetIds,
  skillBatchBindingOperations,
  skillStatus,
  skillFailure,
  skillConfigurationJob,
  skillConfigurationFeedback,
  skillCanCheckUpdates,
  skillNextCheck,
  skillSourceName,
  skillSourceFailure,
  skillUnlinkedManagedSkills,
  skillFollowsAllLocations,
  parseSkillInstallInput,
  type SkillFilter,
} from "@t3tools/shared/skillsUi";
import { useUiLanguage, useUiTranslation } from "../../lib/useUiTranslation";
import { AppText as Text } from "../../components/ui/AppText";
import { ROW_MIN_HEIGHT as ANDROID_ROW_MIN_HEIGHT } from "../../components/ui/listMetrics.android";
import { ControlPill } from "../../components/ui/ControlPill";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Notice } from "../../components/ui/Notice";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Sheet } from "../../components/ui/Sheet";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SettingsScreen } from "./components/SettingsScreen";
import { SkillCopySheet } from "./SkillCopySheet";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useEnvironments } from "../../state/environments";

type Mutate = (input: SkillMutation) => Promise<boolean>;
type Inspect = (input: SkillInspect) => Promise<SkillInspection | null>;
function Field({
  label,
  value,
  onChange,
  onBlur,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
}) {
  return (
    <View className="gap-1">
      <Text className="text-xs text-foreground-muted">{label}</Text>
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
        autoCapitalize="none"
        autoCorrect={false}
        value={value}
        onChangeText={onChange}
        onBlur={onBlur}
      />
    </View>
  );
}
function SkillDate({ value }: { value: string | null }) {
  const t = useUiTranslation();
  const locale = useUiLanguage();
  return (
    <Text className="text-xs text-foreground-muted">
      {value ? new Date(value).toLocaleString(locale) : t("Not scheduled")}
    </Text>
  );
}
function Policy({
  value,
  disabled,
  onChange,
}: {
  value: SkillUpdatePolicy;
  disabled: boolean;
  onChange: (value: SkillUpdatePolicy) => void;
}) {
  const t = useUiTranslation();
  return (
    <Menu
      actions={Object.entries(skillPolicies)
        .filter(([id]) => id !== "manual")
        .map(([id, title]) => ({
          id,
          title: t(title),
          attributes: { disabled },
        }))}
      onPressAction={({ nativeEvent }) => {
        const policy = Object.keys(skillPolicies).find((key) => key === nativeEvent.event) as
          | SkillUpdatePolicy
          | undefined;
        if (policy && !disabled) onChange(policy);
      }}
    >
      <ControlPill
        label={t(skillPolicies[value])}
        accessibilityLabel={t("Update policy")}
        disabled={disabled}
      />
    </Menu>
  );
}
function SourcesMenu({
  data,
  value,
  onChange,
}: {
  data: SkillSnapshot;
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useUiTranslation();
  const source = data.sources.find((entry) => entry.id === value && entry.enabled);
  return (
    <Menu
      actions={data.sources
        .filter((entry) => entry.enabled)
        .map((entry) => ({ id: entry.id, title: skillSourceName(entry, t) }))}
      onPressAction={({ nativeEvent }) => onChange(nativeEvent.event)}
    >
      <ControlPill
        label={source ? skillSourceName(source, t) : t("Choose source")}
        accessibilityLabel={t("Skill source")}
      />
    </Menu>
  );
}
function TargetSelection({
  data,
  selected,
  disabled,
  onChange,
  removing = false,
}: {
  data: SkillSnapshot;
  selected: ReadonlyArray<string>;
  disabled: boolean;
  onChange: (ids: string[]) => void;
  removing?: boolean;
}) {
  const t = useUiTranslation();
  const groups = skillTargetGroups(data.targets).filter((group) => group.enabled);
  const selectedCount = groups.filter((group) =>
    group.targets.some((target) => selected.includes(target.id)),
  ).length;
  const allSelected = groups.length > 0 && selectedCount === groups.length;
  return (
    <View className="gap-3">
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={t("Select all locations")}
        accessibilityState={{
          checked: selectedCount > 0 && !allSelected ? "mixed" : allSelected,
          disabled: disabled || !groups.length,
        }}
        disabled={disabled || !groups.length}
        className="min-h-11 flex-row items-center gap-3"
        onPress={() => {
          const ids = groups.flatMap((group) => group.targets.map((target) => target.id));
          onChange(
            allSelected
              ? selected.filter((id) => !ids.includes(id))
              : [...new Set([...selected, ...ids])],
          );
        }}
      >
        <SymbolView
          name={allSelected ? "checkmark.circle.fill" : selectedCount ? "minus" : "circle"}
          size={22}
          tintColorClassName={disabled ? "accent-icon-subtle" : "accent-primary"}
        />
        <Text className="text-xs text-foreground-muted">
          {t("{count} locations selected", { count: selectedCount })}
        </Text>
      </Pressable>
      {!removing && (
        <Text className="text-xs text-foreground-muted">
          {t("Existing files at selected locations are backed up and replaced with managed links.")}
        </Text>
      )}
      {groups.map((group) => (
        <View key={group.directory} className="flex-row items-center gap-3">
          <View className="min-w-0 flex-1">
            <Text className="text-foreground">
              {group.targets
                .map((target) =>
                  target.id === "directory:shared" ? t("Shared skills") : target.label,
                )
                .join(" · ")}
            </Text>
            <Text selectable className="text-xs text-foreground-muted">
              {group.directory}
            </Text>
          </View>
          <Switch
            accessibilityLabel={group.targets.map((target) => target.label).join(", ")}
            value={group.targets.some((target) => selected.includes(target.id))}
            disabled={disabled}
            onValueChange={(enabled) =>
              onChange(
                enabled
                  ? [...new Set([...selected, ...group.targets.map((target) => target.id)])]
                  : selected.filter((id) => !group.targets.some((target) => target.id === id)),
              )
            }
          />
        </View>
      ))}
    </View>
  );
}
function BatchBindings({
  skills,
  data,
  mutate,
  disabled,
  onClose,
}: {
  skills: ReadonlyArray<ManagedSkill>;
  data: SkillSnapshot;
  mutate: Mutate;
  disabled: boolean;
  onClose: () => void;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<"add" | "remove">("add");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const operations = skillBatchBindingOperations(
    skills,
    data.targets,
    selected,
    mode,
    data.incrementalLocationChanges,
  );
  const unavailable =
    disabled ||
    saving ||
    skills.some((skill) => skill.status === "fetching" || skill.status === "removing");
  return (
    <Sheet title={t("Usage locations")} onClose={onClose} dismissDisabled={saving}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(20, insets.bottom) }}
      >
        <Text className="text-sm text-foreground-muted">
          {t("Changes apply to {count} skills", { count: skills.length })}
        </Text>
        <SegmentedControl
          selected={mode}
          onSelect={(value) => {
            if (!unavailable) setMode(value);
          }}
          options={[
            { value: "add", label: t("Add locations") },
            { value: "remove", label: t("Remove locations") },
          ]}
        />
        <TargetSelection
          data={data}
          selected={selected}
          onChange={setSelected}
          disabled={unavailable}
          removing={mode === "remove"}
        />
        {operations === null && (
          <Text accessibilityRole="alert" className="text-danger-foreground">
            {gt`Update this environment to change skills with unavailable usage locations.`}
          </Text>
        )}
        {skills.length > 200 && (
          <Text accessibilityRole="alert" className="text-danger-foreground">
            {t("Select up to 200 skills.")}
          </Text>
        )}
        <ControlPill
          label={t(saving ? "Saving..." : "Apply")}
          variant="primary"
          disabled={unavailable || skills.length > 200 || !operations?.length}
          onPress={() => {
            if (unavailable || savingRef.current || !operations?.length) return;
            savingRef.current = true;
            setSaving(true);
            void mutate({ type: "batch", operations }).then((ok) => {
              savingRef.current = false;
              setSaving(false);
              if (ok) onClose();
            });
          }}
        />
      </ScreenScrollView>
    </Sheet>
  );
}

type InstallDraft = Extract<SkillAction, { type: "install" }>;

function Install({
  data,
  disabled,
  mutate,
  onClose,
  existing,
  initialDraft,
}: {
  data: SkillSnapshot;
  disabled: boolean;
  mutate: Mutate;
  onClose: () => void;
  existing?: ManagedSkill;
  initialDraft?: InstallDraft | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const [sourceId, setSourceId] = useState(
    () =>
      existing?.sourceId ??
      (initialDraft && data.sources.some((s) => s.id === initialDraft.sourceId && s.enabled)
        ? initialDraft.sourceId
        : undefined) ??
      data.sources.find((source) => source.enabled)?.id ??
      "",
  );
  const [locator, setLocator] = useState(
    existing && !existing.snapshotOnly ? existing.locator : (initialDraft?.locator ?? ""),
  );
  const [name, setName] = useState(existing?.requestedSkill ?? initialDraft?.skill ?? "");
  const [targets, setTargets] = useState(() =>
    initialDraft ? [...initialDraft.targetIds] : skillDefaultTargetIds(data.targets),
  );
  const [followAll, setFollowAll] = useState(() =>
    initialDraft?.bindingScope
      ? initialDraft.bindingScope === "all"
      : (initialDraft
          ? initialDraft.targetIds.length
          : skillDefaultTargetIds(data.targets).length) > 0,
  );
  const [policy, setPolicy] = useState<SkillUpdatePolicy>(initialDraft?.policy ?? "automatic");
  const [advanced, setAdvanced] = useState(false);
  const [parsedCommand, setParsedCommand] = useState(false);
  const source = data.sources.find((entry) => entry.id === sourceId);
  const needsSkillInput =
    Boolean(existing) ||
    source?.kind === "skills" ||
    (source?.kind === "mtskills" && locator.trim() === "mt");
  const applyParsedInput = (rawValue: string, allowCommandRewrite: boolean) => {
    if (existing) return false;
    const parsed = parseSkillInstallInput(rawValue, data.sources);
    if (parsed?.matchedCommand && allowCommandRewrite) {
      if (parsed.sourceId) setSourceId(parsed.sourceId);
      setLocator(parsed.locator);
      setName(parsed.skill);
      setParsedCommand(true);
      return true;
    }
    if (
      parsed?.sourceId &&
      parsed.sourceId !== sourceId &&
      /^(?:https?:\/\/|git@|\/|~\/)/.test(rawValue.trim())
    ) {
      setSourceId(parsed.sourceId);
    }
    return false;
  };
  const handleLocatorChange = (rawValue: string) => {
    const isBulkInsert = rawValue.length - locator.length > 3;
    if (applyParsedInput(rawValue, isBulkInsert)) return;
    setParsedCommand(false);
    setLocator(rawValue);
  };
  return (
    <View className="gap-4 border-t border-border-subtle p-4">
      <Text className="font-semibold text-foreground">
        {t(existing ? "Connect update source" : "Install skill")}
      </Text>
      <SourcesMenu data={data} value={sourceId} onChange={setSourceId} />
      <Field
        label={t("Skill location")}
        value={locator}
        onChange={handleLocatorChange}
        onBlur={() => {
          applyParsedInput(locator, true);
        }}
      />
      {parsedCommand && (
        <Text className="text-xs text-foreground-muted">
          {gt`Parsed install command automatically.`}
        </Text>
      )}
      {!existing && (
        <Text className="text-xs text-foreground-muted">
          {gt`Paste a repository, local path, or CLI command (npx skills add ..., mtskills i ...).`}
        </Text>
      )}
      {needsSkillInput && (
        <Field
          label={t(source?.kind === "mtskills" ? "Market ID (for mt)" : "Skill name (optional)")}
          value={name}
          onChange={setName}
        />
      )}
      <Text className="text-xs text-foreground-muted">
        {t("Paths and credentials belong to the selected environment.")}
      </Text>
      {!existing && (
        <>
          <Text className="text-foreground">{t("Automatic updates by default")}</Text>
          <Text className="text-xs text-foreground-muted">
            {t(
              "Checks daily and applies changes when agents are idle. No confirmation is needed for each update.",
            )}
          </Text>
          <ControlPill label={t("Advanced options")} onPress={() => setAdvanced(!advanced)} />
          {advanced && <Policy value={policy} disabled={disabled} onChange={setPolicy} />}
          <TargetSelection
            data={data}
            selected={targets}
            disabled={disabled}
            onChange={(nextIds) => {
              setTargets(nextIds);
              if (nextIds.length === 0) setFollowAll(false);
            }}
          />
          {targets.length > 0 && (
            <View className="flex-row items-center gap-3">
              <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
                {gt`Automatically link to new enabled locations`}
              </Text>
              <Switch
                accessibilityLabel={gt`Automatically link to new enabled locations`}
                value={followAll}
                disabled={disabled}
                onValueChange={setFollowAll}
              />
            </View>
          )}
          {!targets.length && (
            <Text className="text-xs text-foreground-muted">
              {t("Saved to the library only. Assign a location when you want an agent to use it.")}
            </Text>
          )}
        </>
      )}
      <View className="flex-row flex-wrap gap-2">
        <ControlPill label={t("Cancel")} onPress={onClose} />
        <ControlPill
          variant="primary"
          label={t(existing ? "Save source" : targets.length ? "Install" : "Save to library")}
          disabled={
            disabled ||
            !locator.trim() ||
            !data.sources.find((source) => source.id === sourceId)?.enabled
          }
          onPress={() => {
            const parsed = existing ? null : parseSkillInstallInput(locator, data.sources);
            const effectiveSourceId =
              parsed?.matchedCommand && parsed.sourceId ? parsed.sourceId : sourceId;
            const effectiveSource = data.sources.find((entry) => entry.id === effectiveSourceId);
            const effectiveLocator = (parsed?.matchedCommand ? parsed.locator : locator).trim();
            const effectiveSkillRaw = parsed?.matchedCommand ? parsed.skill : name;
            const effectiveNeedsSkill =
              Boolean(existing) ||
              effectiveSource?.kind === "skills" ||
              (effectiveSource?.kind === "mtskills" && effectiveLocator === "mt");
            const action: SkillMutation = existing
              ? {
                  type: "origin",
                  id: existing.id,
                  sourceId,
                  locator: locator.trim(),
                  skill: name.trim(),
                }
              : {
                  type: "install",
                  sourceId: effectiveSourceId,
                  locator: effectiveLocator,
                  skill: effectiveNeedsSkill ? effectiveSkillRaw.trim() : "",
                  targetIds: targets,
                  bindingScope: followAll && targets.length > 0 ? "all" : "selected",
                  ...(policy !== "automatic" ? { policy } : {}),
                };
            void mutate(action).then((ok) => {
              if (ok) onClose();
            });
          }}
        />
      </View>
    </View>
  );
}
function SkillPackageGroup({
  name,
  count,
  search,
  children,
}: {
  name: string;
  count: number;
  search: string;
  children: ReactNode;
}) {
  const t = useUiTranslation();
  const [expanded, setExpanded] = useState(false);
  if (count === 1) return children;
  return (
    <View className="gap-3 border-t border-border-subtle py-3">
      <ControlPill
        variant="pill"
        label={`${name} · ${t("{count} subskills", { count })}`}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded || search.trim() ? children : null}
    </View>
  );
}
function SkillFilesSection({
  source,
  inspect,
  disabled,
}: {
  source: SkillCopySource;
  inspect: Inspect;
  disabled: boolean;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [inspection, setInspection] = useState<SkillInspection | null>(null);
  const [selectedFile, setSelectedFile] = useState("");
  const [loadedFiles, setLoadedFiles] = useState<
    Record<string, { readonly text: string; readonly truncated: boolean }>
  >({});
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (inspection) return;
    setLoading(true);
    setFailed(false);
    const result = await inspect({ type: "view", source });
    setLoading(false);
    if (!result) {
      setFailed(true);
      return;
    }
    const initialFile = result.files.some((file) => file.path === "SKILL.md")
      ? "SKILL.md"
      : (result.files[0]?.path ?? "");
    const seeded: Record<string, { readonly text: string; readonly truncated: boolean }> = {};
    for (const file of result.files) {
      if (file.path === initialFile) {
        seeded[file.path] = { text: file.after, truncated: result.truncated };
      } else if (file.after.length > 0) {
        seeded[file.path] = { text: file.after, truncated: false };
      }
    }
    setInspection(result);
    setSelectedFile(initialFile);
    setLoadedFiles(seeded);
  };

  const selectFile = async (filePath: string) => {
    setSelectedFile(filePath);
    setFailed(false);
    if (filePath in loadedFiles) return;
    setLoading(true);
    const result = await inspect({ type: "view", source, file: filePath });
    setLoading(false);
    if (!result) {
      setFailed(true);
      return;
    }
    const matched = result.files.find((entry) => entry.path === filePath);
    setLoadedFiles((previous) => ({
      ...previous,
      [filePath]: { text: matched?.after ?? "", truncated: result.truncated },
    }));
  };

  const activeContent = selectedFile ? loadedFiles[selectedFile] : undefined;

  return (
    <View className="gap-2 pt-2">
      <View className="flex-row flex-wrap gap-2">
        <ControlPill
          label={open ? gt`Hide files` : gt`View files`}
          disabled={disabled || loading}
          onPress={() => void toggle()}
        />
      </View>
      {open && (
        <View className="gap-2 rounded-xl border border-border-subtle p-3">
          {inspection?.directory && (
            <Text selectable className="text-xs text-foreground-muted">
              {inspection.directory}
            </Text>
          )}
          {inspection && inspection.files.length > 1 && (
            <View className="flex-row flex-wrap gap-2">
              {inspection.files.map((file) => (
                <ControlPill
                  key={file.path}
                  label={file.path}
                  variant={file.path === selectedFile ? "primary" : "pill"}
                  onPress={() => void selectFile(file.path)}
                />
              ))}
            </View>
          )}
          {loading ? (
            <Text className="text-xs text-foreground-muted">{gt`Loading file...`}</Text>
          ) : failed ? (
            <Text className="text-xs text-danger-foreground">{gt`Unable to load skill files.`}</Text>
          ) : activeContent?.truncated ? (
            <Text className="text-xs text-foreground-muted">
              {t("Large or binary files are listed without a text preview.")}
            </Text>
          ) : inspection ? (
            <View className="gap-1">
              {!!selectedFile && (
                <Text className="text-xs font-t3-medium text-foreground">{selectedFile}</Text>
              )}
              <Text selectable className="font-mono text-xs text-foreground-muted">
                {activeContent?.text ?? ""}
              </Text>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
function DiscoveredSkillDetails({
  skill,
  inspect,
  disabled,
}: {
  skill: DiscoveredSkill;
  inspect: Inspect;
  disabled: boolean;
}) {
  const t = useUiTranslation();
  return (
    <View className="min-w-0 flex-1 gap-2 py-4">
      <Text className="text-xs text-foreground-muted">
        {t(skill.external ? "Maintained externally" : "Unmanaged")} ·{" "}
        {(skill.providers ?? [skill.provider]).join(", ")}
      </Text>
      {!!skill.description && (
        <Text className="text-sm text-foreground-muted">{skill.description}</Text>
      )}
      <SkillFilesSection source={{ path: skill.path }} inspect={inspect} disabled={disabled} />
      <Text className="pt-4 text-xs font-t3-medium text-foreground">{t("Usage locations")}</Text>
      {(skill.paths ?? [skill.path]).map((path) => (
        <Text key={path} selectable className="text-xs text-foreground-muted">
          {path}
        </Text>
      ))}
      {skill.external && (
        <Text className="text-xs text-foreground-muted">
          {t("Update this skill through its plugin or provider.")}
        </Text>
      )}
    </View>
  );
}
function Skill({
  skill,
  data,
  disabled,
  mutate,
  inspect,
}: {
  skill: ManagedSkill;
  data: SkillSnapshot;
  disabled: boolean;
  mutate: Mutate;
  inspect: Inspect;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [choices, setChoices] = useState<string[]>([]);
  const [origin, setOrigin] = useState(false);
  const [inspection, setInspection] = useState<SkillInspection | null>(null);
  const [configuring, setConfiguring] = useState(false);
  const configuration = skillConfigurationJob(skill, data.jobs);
  const name = skill.description ? skill.name : skill.requestedSkill || skill.locator;
  const failure = skillFailure(skill);
  const sourceEnabled = data.sources.some(
    (source) => source.id === skill.sourceId && source.enabled,
  );
  const confirm = (label: string, action: SkillMutation) =>
    Dialog.alert(label, name, [
      { text: t("Cancel"), style: "cancel" },
      { text: t("Continue"), onPress: () => void mutate(action) },
    ]);
  return (
    <View className="gap-3 border-t border-border-subtle py-4">
      <Text className="font-semibold text-foreground">{name}</Text>
      <Text numberOfLines={expanded ? undefined : 1} className="text-sm text-foreground-muted">
        {skill.description}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {t(skillStatus(skill))} · {t(skillPolicies[skill.policy])}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {t("{linked}/{total} locations linked", {
          linked: skill.bindings.filter((target) => target.status === "linked").length,
          total: skill.bindings.length,
        })}
        {skillFollowsAllLocations(skill) ? ` · ${gt`Auto-syncs new locations`}` : ""}
      </Text>
      {skill.bindings.map((target) => (
        <Text key={target.id} selectable className="text-xs text-foreground-muted">
          {target.id === "directory:shared" ? t("Shared skills") : target.label} ·{" "}
          {target.directory}/{target.entryName ?? skill.name}
        </Text>
      ))}
      {configuration?.status === "completed" &&
        skill.bindings.every((binding) => binding.status === "linked") && (
          <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
            {t(
              "Usage locations updated. Running agents may need a new session or reload to use the changes.",
            )}
          </Text>
        )}
      {failure && (
        <Text selectable accessibilityRole="alert" className="text-danger-foreground">
          {t(failure)}
          {expanded && skill.failureDiagnostics ? `\n${skill.failureDiagnostics}` : ""}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        <ControlPill label={t("Details")} onPress={() => setExpanded(!expanded)} />
        {(skill.availableDigest || skill.failureReason === "local-changes") && (
          <ControlPill
            label={t("Review update")}
            disabled={disabled}
            onPress={() => void inspect({ type: "diff", id: skill.id }).then(setInspection)}
          />
        )}
        {skill.status === "pending" && (
          <ControlPill
            label={t("Cancel pending update")}
            disabled={disabled}
            onPress={() => void mutate({ type: "cancel", id: skill.id })}
          />
        )}
      </View>
      {inspection && (
        <View className="gap-3">
          <Text className="text-foreground">
            {t("Current {current} → candidate {candidate}", {
              current: inspection.digest.slice(0, 12),
              candidate: inspection.candidateDigest?.slice(0, 12) ?? t("None"),
            })}
          </Text>
          {inspection.files
            .filter((file) => file.status !== "unchanged")
            .map((file) => (
              <View key={file.path} className="gap-1">
                <Text className="text-foreground">{file.path}</Text>
                <Text selectable className="text-xs text-foreground-muted">
                  {t("Current files")}: {file.before || t("Text preview unavailable")}
                </Text>
                <Text selectable className="text-xs text-foreground-muted">
                  {t("Candidate files")}: {file.after || t("Text preview unavailable")}
                </Text>
              </View>
            ))}
          {inspection.truncated && (
            <Text className="text-xs text-foreground-muted">
              {t("Large or binary files are listed without a text preview.")}
            </Text>
          )}
          <View className="flex-row flex-wrap gap-2">
            {skill.failureReason === "local-changes" && (
              <ControlPill
                label={t("Keep local changes and pin")}
                disabled={disabled}
                onPress={() =>
                  void mutate({
                    type: "resolve",
                    id: skill.id,
                    resolution: "keep",
                    digest: inspection.digest,
                  }).then(() => setInspection(null))
                }
              />
            )}
            <ControlPill
              label={t("Use candidate version")}
              disabled={disabled || !inspection.candidateDigest}
              onPress={() =>
                void mutate({
                  type: "resolve",
                  id: skill.id,
                  resolution: "upstream",
                  digest: inspection.candidateDigest!,
                }).then(() => setInspection(null))
              }
            />
            <ControlPill label={t("Close")} onPress={() => setInspection(null)} />
          </View>
        </View>
      )}
      {expanded && (
        <View className="gap-3">
          <Text className="text-xs text-foreground-muted">
            {t(
              "Files are managed on this environment. Start a new session or reload the provider to use changed files.",
            )}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {skill.locator}
          </Text>
          <Text className="text-xs text-foreground-muted">{t("Last check")}</Text>
          <SkillDate value={skill.checkedAt} />
          <Text className="text-xs text-foreground-muted">{t("Next check")}</Text>
          <SkillDate value={sourceEnabled ? skillNextCheck(skill) : null} />
          <Policy
            value={skill.policy}
            disabled={disabled}
            onChange={(policy) => void mutate({ type: "policy", id: skill.id, policy })}
          />
          {skill.policyOrigin === "legacy" && (
            <Text className="text-xs text-foreground-muted">
              {t("Existing policy kept. Choose a policy to confirm your preference.")}
            </Text>
          )}
          <View className="flex-row flex-wrap gap-2">
            <ControlPill
              label={t("Check updates")}
              disabled={disabled || !skillCanCheckUpdates(skill, data.sources)}
              onPress={() => void mutate({ type: "check", id: skill.id })}
            />
            <ControlPill
              label={t("Connect update source")}
              disabled={disabled}
              onPress={() => setOrigin(!origin)}
            />
          </View>
          {skill.activeDigest && (
            <SkillFilesSection
              key={skill.activeDigest}
              source={{ id: skill.id }}
              inspect={inspect}
              disabled={disabled}
            />
          )}
          {origin && (
            <Install
              data={data}
              disabled={disabled}
              mutate={mutate}
              onClose={() => setOrigin(false)}
              existing={skill}
            />
          )}
          {skill.choices?.length ? (
            <View className="gap-3">
              <Text className="text-sm text-foreground">{t("Choose skills to install")}</Text>
              {skill.choices.map((choice) => (
                <View key={choice} className="flex-row items-center justify-between gap-2">
                  <Text className="min-w-0 flex-1 text-foreground">{choice}</Text>
                  <Switch
                    accessibilityLabel={choice}
                    disabled={disabled || !sourceEnabled}
                    value={choices.includes(choice)}
                    onValueChange={(enabled) =>
                      setChoices(
                        enabled
                          ? [...choices, choice]
                          : choices.filter((value) => value !== choice),
                      )
                    }
                  />
                </View>
              ))}
              <ControlPill
                variant="pill"
                label={t("Install selected ({count})", { count: choices.length })}
                disabled={disabled || !sourceEnabled || !choices.length || choices.length > 200}
                onPress={() => void mutate(skillSelection(skill, choices))}
              />
            </View>
          ) : null}
          <View className="flex-row items-center gap-3">
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
              {gt`Automatically link to new enabled locations`}
            </Text>
            <Switch
              accessibilityLabel={gt`Automatically link to new enabled locations`}
              value={skillFollowsAllLocations(skill)}
              disabled={
                disabled ||
                configuring ||
                configuration?.status === "queued" ||
                configuration?.status === "running"
              }
              onValueChange={async (enabled) => {
                setConfiguring(true);
                await mutate({
                  type: "configure",
                  id: skill.id,
                  bindingScope: enabled ? "all" : "selected",
                });
                setConfiguring(false);
              }}
            />
          </View>
          <TargetSelection
            data={data}
            selected={skillBindingTargetIds(data.targets, skill.bindings)}
            disabled={
              disabled ||
              configuring ||
              configuration?.status === "queued" ||
              configuration?.status === "running"
            }
            onChange={async (targetIds) => {
              setConfiguring(true);
              await mutate({ type: "configure", id: skill.id, targetIds, policy: skill.policy });
              setConfiguring(false);
            }}
          />
          {configuration?.status === "failed" && (
            <ErrorBanner message={t(skillFailureMessage(configuration.reason ?? "io"))} />
          )}
          {skill.bindings
            .filter((target) => target.status !== "linked")
            .map((target) => (
              <Text key={target.id} className="text-danger-foreground">
                {target.label}: {t(target.status === "conflict" ? "Conflict" : "Missing")}
                {"\n"}
                {target.directory}/{target.entryName ?? skill.name}
              </Text>
            ))}
          {Boolean(skill.backups?.length) && (
            <View className="gap-2">
              <Text className="font-semibold text-foreground">{t("Original backups")}</Text>
              {skill.backups?.map((entry) => (
                <View key={entry.backup} className="gap-1">
                  <Text selectable className="text-xs text-foreground-muted">
                    {entry.original}
                  </Text>
                  <Text selectable className="text-xs text-foreground-muted">
                    {t("Backup: {path}", { path: entry.backup })}
                  </Text>
                </View>
              ))}
            </View>
          )}
          <Text className="font-semibold text-foreground">{t("Version history")}</Text>
          {[...skill.versions].reverse().map((version) => (
            <View key={version.digest} className="flex-row items-center justify-between gap-3">
              <Text className="font-mono text-xs text-foreground-muted">
                {version.label ?? version.digest.slice(0, 12)}
              </Text>
              {version.digest === skill.activeDigest ? (
                <Text className="text-xs text-foreground-muted">{t("Current")}</Text>
              ) : (
                <ControlPill
                  label={t("Restore and pin")}
                  disabled={disabled}
                  onPress={() =>
                    void mutate({ type: "rollback", id: skill.id, digest: version.digest })
                  }
                />
              )}
            </View>
          ))}
          <View className="flex-row flex-wrap gap-2">
            <ControlPill
              label={t("Stop managing, keep files")}
              disabled={disabled}
              onPress={() =>
                confirm(
                  t("Stop managing {name} and keep its files at the linked locations?", { name }),
                  { type: "unmanage", id: skill.id, restore: false },
                )
              }
            />
            {Boolean(skill.backups?.length) && (
              <ControlPill
                label={t("Restore original locations")}
                disabled={disabled}
                onPress={() =>
                  confirm(
                    t("Restore the original locations of {name} and stop managing it?", { name }),
                    { type: "unmanage", id: skill.id, restore: true },
                  )
                }
              />
            )}
            <ControlPill
              label={t("Uninstall")}
              disabled={disabled}
              onPress={() =>
                confirm(
                  t(
                    "Uninstall {name} and its managed links? Original adoption backups will be restored.",
                    { name },
                  ),
                  { type: "remove", id: skill.id },
                )
              }
            />
          </View>
        </View>
      )}
    </View>
  );
}
function Source({
  source,
  mutate,
  disabled,
}: {
  source: SkillSource;
  mutate: Mutate;
  disabled: boolean;
}) {
  const t = useUiTranslation();
  const [draft, setDraft] = useState(source);
  const [expanded, setExpanded] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const failure = source.health?.reason ? skillFailureMessage(source.health.reason) : null;
  const diagnostics =
    failure && source.health?.detail && source.health.detail !== failure
      ? source.health.detail
      : null;
  return (
    <View className="gap-3 border-t border-border-subtle py-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="min-w-0 flex-1 text-foreground">{skillSourceName(source, t)}</Text>
        <View className="flex-row items-center gap-2">
          <ControlPill
            variant="pill"
            label={t("Check availability")}
            disabled={disabled}
            onPress={() => void mutate({ type: "source.check", sourceId: source.id })}
          />
          <Switch
            accessibilityLabel={t("Enable {name}", { name: skillSourceName(source, t) })}
            disabled={disabled}
            value={source.enabled}
            onValueChange={(enabled) =>
              void mutate({ type: "source.save", source: { ...source, enabled } })
            }
          />
        </View>
      </View>
      {failure ? (
        <View className="gap-2">
          <ErrorBanner message={t(failure)} />
          {diagnostics && (
            <>
              <ControlPill
                variant="pill"
                label={t(showDiagnostics ? "Hide details" : "Error details")}
                onPress={() => setShowDiagnostics(!showDiagnostics)}
              />
              {showDiagnostics && (
                <Text selectable className="text-xs text-foreground-muted">
                  {diagnostics}
                </Text>
              )}
            </>
          )}
        </View>
      ) : (
        <Text selectable className="text-xs text-foreground-muted">
          {source.health ? t(source.health.detail) : t("Not checked")}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        <ControlPill label={t("Configuration")} onPress={() => setExpanded(!expanded)} />
      </View>
      {expanded && (
        <>
          <Field
            label={t("Source label")}
            value={draft.label}
            onChange={(label) => setDraft({ ...draft, label })}
          />
          {source.kind !== "local" && (
            <>
              <Field
                label={t("Installer executable")}
                value={draft.executable}
                onChange={(executable) => setDraft({ ...draft, executable })}
              />
              <Field
                label={t("npm registry")}
                value={draft.registry}
                onChange={(registry) => setDraft({ ...draft, registry })}
              />
              <ControlPill
                label={t("Prepare installer")}
                disabled={disabled}
                onPress={() => void mutate({ type: "source.prepare", sourceId: source.id })}
              />
            </>
          )}
          <ControlPill
            label={t("Save source")}
            disabled={disabled}
            onPress={() =>
              void mutate({ type: "source.save", source: { ...draft, enabled: source.enabled } })
            }
          />
          <ControlPill
            label={t("Remove source")}
            disabled={disabled}
            onPress={() =>
              Dialog.alert(t("Remove source"), source.label, [
                { text: t("Cancel"), style: "cancel" },
                {
                  text: t("Remove"),
                  style: "destructive",
                  onPress: () => void mutate({ type: "source.remove", sourceId: source.id }),
                },
              ])
            }
          />
        </>
      )}
    </View>
  );
}
function EnvironmentSkills({ environmentId }: { environmentId: EnvironmentId }) {
  const t = useUiTranslation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const showCopy =
    environments.some(
      (env) => env.environmentId === environmentId && env.connection.phase === "connected",
    ) &&
    environments.some(
      (env) => env.environmentId !== environmentId && env.connection.phase === "connected",
    );
  const query = useEnvironmentQuery(serverEnvironment.skills({ environmentId, input: {} }));
  const permitted = useAtomValue(serverEnvironment.mutateSkills.permissionAtom(environmentId));
  const command = useAtomCommand(serverEnvironment.mutateSkills);
  const inspector = useAtomCommand(serverEnvironment.inspectSkills);
  const [tab, setTab] = useState("skills");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [selectedSourceFilter, setSourceFilter] = useState<string | null>(null);
  const [selectedLocationFilter, setLocationFilter] = useState<string | null>(null);
  const [showExternal, setShowExternal] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installDraft, setInstallDraft] = useState<InstallDraft | undefined>(undefined);
  const openInstall = (draft?: InstallDraft) => {
    setInstallDraft(draft);
    setInstalling(true);
  };
  const [copying, setCopying] = useState(false);
  const [batchBindings, setBatchBindings] = useState(false);
  const [previews, setPreviews] = useState<
    Array<{ skill: DiscoveredSkill; preview: SkillInspection }>
  >([]);
  const [locations, setLocations] = useState<Record<string, string[]>>({});
  const [previewError, setPreviewError] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [directory, setDirectory] = useState("");
  const [label, setLabel] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [selectedSourceKind, setSourceKind] = useState<SkillSource["kind"]>("skills");
  const mutate: Mutate = async (input) =>
    (await command({ environmentId, input }))._tag === "Success";
  const inspect: Inspect = async (input) => {
    const result = await inspector({ environmentId, input });
    return result._tag === "Success" ? result.value : null;
  };
  const preview = async (skills: DiscoveredSkill[]) => {
    if (!data) return;
    setPreviewing(true);
    const results = [];
    for (const skill of skills) {
      const result = await inspect({ type: "adopt", path: skill.path });
      if (result) results.push({ skill, preview: result });
    }
    setLocations(
      Object.fromEntries(
        results.map(({ skill }) => [
          skill.path,
          skillDefaultTargetIds(data.targets, skill.targetIds),
        ]),
      ),
    );
    setPreviewError(results.length !== skills.length);
    setPreviews(results);
    setPreviewing(false);
  };
  const meituanEnabled =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.meituanIntegrationEnabled ===
    true;
  const data = query.data
    ? {
        ...query.data,
        sources: query.data.sources.map((source) =>
          source.kind === "mtskills" && !meituanEnabled ? { ...source, enabled: false } : source,
        ),
      }
    : null;
  if (!data)
    return (
      <Text
        accessibilityRole={query.error ? "alert" : undefined}
        className="p-4 text-foreground-muted"
      >
        {t(
          query.error
            ? "Skills could not be loaded. Reconnect the environment and retry."
            : "Loading skills...",
        )}
      </Text>
    );
  const disabled = !permitted;
  const visibleSources = data.sources.filter(
    (source) => source.kind !== "mtskills" || source.enabled,
  );
  const skillsEnabled = visibleSources.some((source) => source.kind === "mtskills");
  const sourceKind =
    selectedSourceKind === "mtskills" && !skillsEnabled ? null : selectedSourceKind;
  const sourceFilter =
    selectedSourceFilter === "" ||
    visibleSources.some((source) => source.id === selectedSourceFilter)
      ? selectedSourceFilter
      : null;
  const failedSource = skillSourceFailure(data);
  const configurationFeedback = skillConfigurationFeedback(data);
  const {
    rows,
    counts,
    sourceCounts,
    locationFilter,
    locations: filterLocations,
  } = skillRows(data, search, filter, showExternal, sourceFilter, selectedLocationFilter);
  const namedLocations = filterLocations.map((location) => ({
    ...location,
    name: skillLocationName(location.targets, t),
  }));
  const locationName = namedLocations.find(
    (location) => location.directory === locationFilter,
  )?.name;
  const chosen = data.skills.filter((skill) => selected.includes(skill.id));
  const discovered = data.discovered.filter(
    (skill) => selected.includes(skill.identity ?? skill.path) && !skill.external,
  );
  const detail = detailKey
    ? skillRows(data, "", "all", true).rows.find((row) => row.key === detailKey)
    : undefined;
  const chosenCheckable = chosen.filter((skill) => skillCanCheckUpdates(skill, data.sources));
  const chosenUpdatable = chosen.filter(
    (skill) =>
      skill.availableDigest &&
      skill.policy !== "pinned" &&
      data.sources.some((source) => source.id === skill.sourceId && source.enabled),
  );
  const selectionActions = selecting && tab === "skills" && (
    <View
      className="border-t border-border-subtle bg-sheet px-5 pt-3"
      style={{ paddingBottom: Math.max(12, insets.bottom) }}
    >
      <View className="flex-row items-center gap-3">
        <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
          {t("{count} selected", { count: selected.length })}
        </Text>
        <ControlPill
          icon="xmark"
          accessibilityLabel={t("Clear selection")}
          onPress={() => {
            setSelected([]);
            setSelecting(false);
          }}
        />
        {showCopy && (
          <ControlPill
            icon="square.on.square"
            accessibilityLabel={t("Copy to environment...")}
            variant="primary"
            disabled={disabled || chosen.length + discovered.length === 0}
            onPress={() => setCopying(true)}
          />
        )}
        {chosen.length > 0 && (
          <ControlPill
            icon="folder"
            accessibilityLabel={t("Usage locations")}
            disabled={disabled}
            onPress={() => setBatchBindings(true)}
          />
        )}
        <Menu
          actions={[
            { id: "select-all", title: t("Select filtered skills") },
            ...(discovered.length
              ? [
                  {
                    id: "adopt",
                    title: t("Adopt selected ({count})", { count: discovered.length }),
                    attributes: { disabled: disabled || previewing },
                  },
                ]
              : []),
            ...(chosen.length
              ? [
                  {
                    id: "check",
                    title: t("Check updates"),
                    attributes: { disabled: disabled || chosenCheckable.length === 0 },
                  },
                  {
                    id: "update",
                    title: t("Apply available updates"),
                    attributes: { disabled: disabled || chosenUpdatable.length === 0 },
                  },
                  ...Object.entries(skillPolicies)
                    .filter(([id]) => id !== "manual")
                    .map(([id, title]) => ({
                      id: `policy:${id}`,
                      title: t(title),
                      attributes: { disabled },
                    })),
                ]
              : []),
          ]}
          onPressAction={({ nativeEvent }) => {
            const action = nativeEvent.event;
            if (action === "select-all") {
              setSelected(
                rows
                  .filter((row) => row.kind === "managed" || !row.skill.external)
                  .map((row) => row.key),
              );
              return;
            }
            if (disabled) return;
            if (action === "adopt") {
              if (!previewing) void preview(discovered);
              return;
            }
            if (action === "check") {
              if (!chosenCheckable.length) return;
              void mutate({
                type: "batch",
                operations: chosenCheckable.map((skill) => ({ type: "check", id: skill.id })),
              });
            } else if (action === "update") {
              if (!chosenUpdatable.length) return;
              void mutate({
                type: "batch",
                operations: chosenUpdatable.map((skill) => ({
                  type: "update",
                  id: skill.id,
                  digest: skill.availableDigest!,
                })),
              });
            } else {
              const policy = Object.keys(skillPolicies).find((id) => action === `policy:${id}`) as
                | SkillUpdatePolicy
                | undefined;
              if (policy)
                void mutate({
                  type: "batch",
                  operations: chosen.map((skill) => ({ type: "policy", id: skill.id, policy })),
                });
            }
          }}
        >
          <ControlPill icon="ellipsis" accessibilityLabel={t("Batch actions")} />
        </Menu>
      </View>
    </View>
  );
  const pendingJobs = (data.jobs ?? []).filter(
    (job) => job.status === "queued" || job.status === "running" || job.status === "waiting",
  );
  return (
    <View className="flex-1">
      {batchBindings && (
        <BatchBindings
          skills={chosen}
          data={data}
          mutate={mutate}
          disabled={disabled}
          onClose={() => setBatchBindings(false)}
        />
      )}
      {detail && (
        <Sheet title={detail.name} onClose={() => setDetailKey(null)}>
          <ScreenScrollView
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 20, paddingBottom: Math.max(20, insets.bottom) }}
          >
            {detail.kind === "managed" ? (
              <Skill
                skill={detail.skill}
                data={data}
                disabled={disabled || detail.skill.status === "fetching"}
                mutate={mutate}
                inspect={inspect}
              />
            ) : (
              <DiscoveredSkillDetails skill={detail.skill} inspect={inspect} disabled={disabled} />
            )}
          </ScreenScrollView>
        </Sheet>
      )}
      {configurationFeedback && (
        <View className="px-5 pt-3">
          <Notice
            tone={configurationFeedback.status === "failed" ? "danger" : "default"}
            message={t(configurationFeedback.message)}
          />
        </View>
      )}
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4 pb-8"
      >
        {copying && (
          <SkillCopySheet
            environmentId={environmentId}
            items={[
              ...chosen.map((skill) => ({ name: skill.name, source: { id: skill.id } })),
              ...discovered.map((skill) => ({ name: skill.name, source: { path: skill.path } })),
            ]}
            onClose={() => setCopying(false)}
          />
        )}
        {disabled && (
          <Text className="text-foreground-muted">
            {t("Read-only access. Full access is required to manage skills.")}
          </Text>
        )}
        <View className="flex-row items-center gap-2">
          <View className="min-w-0 flex-1">
            <Text className="text-sm font-t3-medium text-foreground">
              {tab === "skills"
                ? t("{count} skills", { count: rows.length })
                : t(
                    tab === "sources"
                      ? "Installation sources"
                      : tab === "history"
                        ? "Recent operations"
                        : "Usage locations",
                  )}
            </Text>
          </View>
          <ControlPill
            icon="plus"
            accessibilityLabel={t("Install skill")}
            disabled={disabled}
            onPress={() => {
              if (installing) {
                setInstalling(false);
                setInstallDraft(undefined);
              } else openInstall();
            }}
          />
          {tab === "skills" && (
            <ControlPill
              label={t(selecting ? "Done" : "Select")}
              onPress={() => {
                setSelecting(!selecting);
                setSelected([]);
              }}
            />
          )}
          <Menu
            actions={[
              { id: "skills", title: t("Skills list") },
              { id: "sources", title: t("Installation sources") },
              { id: "targets", title: t("Usage locations") },
              { id: "refresh", title: t("Refresh discoveries"), attributes: { disabled } },
              {
                id: "history",
                title: t("Recent operations ({count})", { count: data.jobs?.length ?? 0 }),
              },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "refresh") {
                if (!disabled) void mutate({ type: "refresh" });
                return;
              }
              setTab(nativeEvent.event);
            }}
          >
            <ControlPill icon="ellipsis" accessibilityLabel={t("Skill management")} />
          </Menu>
        </View>
        {pendingJobs.length > 0 && (
          <View className="gap-2">
            <Notice
              message={t(
                "{running} running · {queued} queued · {waiting} waiting for idle agents",
                {
                  running: pendingJobs.filter((job) => job.status === "running").length,
                  queued: pendingJobs.filter((job) => job.status === "queued").length,
                  waiting: pendingJobs.filter((job) => job.status === "waiting").length,
                },
              )}
            />
            {tab !== "history" && (
              <View className="flex-row">
                <ControlPill
                  label={t("Recent operations ({count})", { count: data.jobs?.length ?? 0 })}
                  onPress={() => setTab("history")}
                />
              </View>
            )}
          </View>
        )}
        {data.lastFailure &&
          data.lastFailureReason !== "select-skill" &&
          (tab !== "sources" || !failedSource) && (
            <View className="gap-2">
              <ErrorBanner
                message={t(
                  data.lastFailureReason
                    ? skillFailureMessage(data.lastFailureReason)
                    : data.lastFailure,
                )}
              />
              {failedSource ? (
                <ControlPill label={t("Installation sources")} onPress={() => setTab("sources")} />
              ) : (
                data.lastFailureDiagnostics && (
                  <>
                    <ControlPill
                      label={t(showDiagnostics ? "Hide details" : "Error details")}
                      onPress={() => setShowDiagnostics(!showDiagnostics)}
                    />
                    {showDiagnostics && (
                      <Text selectable className="text-xs text-foreground-muted">
                        {data.lastFailureDiagnostics}
                      </Text>
                    )}
                  </>
                )
              )}
            </View>
          )}
        {installing && (
          <Install
            key={
              installDraft
                ? `${installDraft.sourceId}:${installDraft.locator}:${installDraft.skill}`
                : "new"
            }
            data={data}
            disabled={disabled}
            mutate={mutate}
            initialDraft={installDraft}
            onClose={() => {
              setInstalling(false);
              setInstallDraft(undefined);
            }}
          />
        )}
        {previewError && (
          <Text accessibilityRole="alert" className="text-danger-foreground">
            {t("Some skills could not be previewed. Refresh discoveries and try again.")}
          </Text>
        )}
        {previews.length > 0 && (
          <View className="gap-3 border-t border-border-subtle py-4">
            <Text className="font-semibold text-foreground">{t("Review adoption")}</Text>
            {previews.map(({ skill, preview: item }) => (
              <View key={skill.path} className="gap-1">
                <Text className="text-foreground">
                  {skill.name} · {item.digest.slice(0, 12)}
                </Text>
                <Text selectable className="text-xs text-foreground-muted">
                  {skill.path}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {item.origin
                    ? `${item.origin.locator} · ${item.origin.evidence}`
                    : t(
                        "Source unknown. A takeover is saved as a local snapshot until a source is connected.",
                      )}
                </Text>
                <TargetSelection
                  data={data}
                  selected={locations[skill.path] ?? []}
                  disabled={disabled}
                  onChange={(ids) => setLocations((current) => ({ ...current, [skill.path]: ids }))}
                />
              </View>
            ))}
            <Text className="text-xs text-foreground-muted">
              {t(
                "Original locations are backed up before switching to managed files. You can restore them when stopping management.",
              )}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <ControlPill
                label={t("Take over selected locations")}
                disabled={
                  disabled ||
                  previews.some(
                    ({ skill }) => !skill.targetIds?.length || !locations[skill.path]?.length,
                  )
                }
                onPress={() => {
                  const allEnabledIds = skillDefaultTargetIds(data.targets);
                  void mutate({
                    type: "batch",
                    operations: previews
                      .filter((item) => !item.preview.external)
                      .map(({ skill, preview: item }) => {
                        const chosenIds = locations[skill.path] ?? [];
                        const allSelected =
                          allEnabledIds.length > 0 &&
                          allEnabledIds.every((id) => chosenIds.includes(id));
                        return {
                          type: "adopt",
                          path: skill.path,
                          digest: item.digest,
                          mode: "takeover",
                          targetIds: chosenIds,
                          bindingScope: allSelected ? "all" : "selected",
                          ...(item.origin ? { origin: item.origin } : {}),
                        };
                      }),
                  }).then((ok) => {
                    if (ok) {
                      setPreviews([]);
                      setSelected([]);
                    }
                  });
                }}
              />
              <ControlPill label={t("Cancel")} onPress={() => setPreviews([])} />
            </View>
          </View>
        )}
        {tab === "skills" && (
          <>
            {data.skills.length + data.discovered.length > 0 && (
              <>
                <View className="flex-row items-center gap-2">
                  <TextInput
                    accessibilityLabel={t("Search skills")}
                    placeholder={t("Search skills")}
                    value={search}
                    onChangeText={setSearch}
                    autoCapitalize="none"
                    autoCorrect={false}
                    className="h-11 min-w-0 flex-1 rounded-lg border border-border-subtle px-3 text-foreground"
                  />
                  <Menu
                    actions={[
                      { id: "select-all", title: t("Select filtered skills") },
                      ...Object.entries(skillFilters).map(([id, title]) => ({
                        id,
                        title: `${t(title)} (${counts[id as SkillFilter]})`,
                      })),
                      {
                        id: "source-all",
                        title: `${sourceFilter === null ? "✓ " : ""}${t("All sources")}`,
                      },
                      ...[
                        ...visibleSources.map((source) => ({
                          id: source.id,
                          label: skillSourceName(source, t),
                        })),
                        { id: "", label: t("Unknown source") },
                      ].map((source) => ({
                        id: `source:${source.id}`,
                        title: `${sourceFilter === source.id ? "✓ " : ""}${source.label} (${sourceCounts[source.id] ?? 0})`,
                      })),
                      {
                        id: "locations",
                        title: t("Usage locations"),
                        subactions: [
                          {
                            id: "location:",
                            title: gt`All usage locations`,
                            state: locationFilter === null ? "on" : "off",
                          },
                          ...namedLocations.map(({ directory, name, available, count }) => {
                            const label = available ? name : gt`${{ name }} (unavailable)`;
                            const sameName = namedLocations.some(
                              (other) => other.name === name && other.directory !== directory,
                            );
                            return {
                              id: `location:${directory}`,
                              title: `${label} (${count})${sameName ? ` · ${directory}` : ""}`,
                              state:
                                locationFilter === directory ? ("on" as const) : ("off" as const),
                            };
                          }),
                        ],
                      },
                      {
                        id: "external",
                        title: `${showExternal ? "✓ " : ""}${t("Show externally maintained skills")}`,
                      },
                    ]}
                    onPressAction={({ nativeEvent }) => {
                      if (nativeEvent.event === "select-all") {
                        setSelecting(true);
                        setSelected(
                          rows
                            .filter((row) => row.kind === "managed" || !row.skill.external)
                            .map((row) => row.key),
                        );
                        return;
                      }
                      if (nativeEvent.event === "source-all") setSourceFilter(null);
                      else if (nativeEvent.event.startsWith("source:"))
                        setSourceFilter(nativeEvent.event.slice(7));
                      else if (nativeEvent.event.startsWith("location:"))
                        setLocationFilter(nativeEvent.event.slice(9) || null);
                      else if (nativeEvent.event === "external") setShowExternal(!showExternal);
                      else setFilter(nativeEvent.event as SkillFilter);
                      setSelected([]);
                    }}
                  >
                    <ControlPill
                      icon={
                        filter === "all" &&
                        sourceFilter === null &&
                        locationFilter === null &&
                        !showExternal
                          ? "line.3.horizontal.decrease.circle"
                          : "line.3.horizontal.decrease.circle.fill"
                      }
                      accessibilityLabel={t("Filter skills")}
                    />
                  </Menu>
                </View>
              </>
            )}
            {filter !== "all" && (
              <Text className="text-xs text-foreground-muted">{t(skillFilters[filter])}</Text>
            )}
            {locationName && <Text className="text-xs text-foreground-muted">{locationName}</Text>}
            {!rows.length && (
              <Text className="text-foreground-muted">
                {t(counts.all ? "No matching skills" : "No skills found in this environment")}
              </Text>
            )}
            {skillGroups(rows).map((group) => (
              <SkillPackageGroup
                key={group.key}
                name={group.name}
                count={group.rows.length}
                search={search}
              >
                {group.rows.map((row) => (
                  <View
                    key={row.key}
                    className="flex-row items-start gap-2 border-t border-border-subtle"
                  >
                    {selecting && (
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityLabel={t("Select {name}", { name: row.name })}
                        accessibilityState={{
                          checked: selected.includes(row.key),
                          disabled: row.kind === "discovered" && row.skill.external,
                        }}
                        className="h-12 w-12 items-center justify-center mt-2"
                        disabled={row.kind === "discovered" && row.skill.external}
                        onPress={() =>
                          setSelected(
                            !selected.includes(row.key)
                              ? [...selected, row.key]
                              : selected.filter((key) => key !== row.key),
                          )
                        }
                      >
                        <SymbolView
                          name={selected.includes(row.key) ? "checkmark.circle.fill" : "circle"}
                          size={22}
                          tintColorClassName={
                            selected.includes(row.key) ? "accent-primary" : "accent-icon-subtle"
                          }
                        />
                      </Pressable>
                    )}
                    <Pressable
                      accessibilityRole={selecting ? "checkbox" : "button"}
                      accessibilityLabel={t(selecting ? "Select {name}" : "View skill {name}", {
                        name: row.name,
                      })}
                      accessibilityState={
                        selecting
                          ? {
                              checked: selected.includes(row.key),
                              disabled: row.kind === "discovered" && row.skill.external,
                            }
                          : undefined
                      }
                      disabled={selecting && row.kind === "discovered" && row.skill.external}
                      className="min-w-0 flex-1 flex-row items-center gap-3 py-4"
                      style={
                        Platform.OS === "android"
                          ? { minHeight: ANDROID_ROW_MIN_HEIGHT.twoLineItem }
                          : undefined
                      }
                      onPress={() => {
                        if (selecting) {
                          if (row.kind === "discovered" && row.skill.external) return;
                          setSelected((current) =>
                            current.includes(row.key)
                              ? current.filter((key) => key !== row.key)
                              : [...current, row.key],
                          );
                        } else setDetailKey(row.key);
                      }}
                    >
                      <View className="min-w-0 flex-1 gap-1.5">
                        <Text
                          numberOfLines={1}
                          className="font-t3-medium text-base text-foreground"
                        >
                          {row.name}
                        </Text>
                        <Text numberOfLines={1} className="text-xs text-foreground-muted">
                          {row.kind === "managed"
                            ? `${t(skillStatus(row.skill))} · ${row.skill.sourceLabel}`
                            : `${t(row.skill.external ? "Maintained externally" : "Unmanaged")} · ${(row.skill.providers ?? [row.skill.provider]).join(", ")}`}
                        </Text>
                        {!!row.skill.description && (
                          <Text numberOfLines={2} className="text-sm text-foreground-muted">
                            {row.skill.description}
                          </Text>
                        )}
                      </View>
                      {!selecting && Platform.OS !== "android" && (
                        <SymbolView
                          name="chevron.right"
                          size={16}
                          tintColorClassName="accent-icon-subtle"
                        />
                      )}
                    </Pressable>
                  </View>
                ))}
              </SkillPackageGroup>
            ))}
          </>
        )}
        {tab === "sources" && (
          <>
            {visibleSources.map((source) => (
              <Source
                key={`${source.id}:${source.enabled}:${source.executable}`}
                source={source}
                mutate={mutate}
                disabled={disabled}
              />
            ))}
            <Field label={t("Source name")} value={sourceName} onChange={setSourceName} />
            <Menu
              actions={["skills", "mtskills", "local"]
                .filter((kind) => kind !== "mtskills" || skillsEnabled)
                .map((kind) => ({
                  id: kind,
                  title: t(
                    kind === "local"
                      ? "Local directory"
                      : kind === "mtskills"
                        ? "Meituan mtskills"
                        : "Vercel skills",
                  ),
                }))}
              onPressAction={({ nativeEvent }) =>
                setSourceKind(nativeEvent.event as SkillSource["kind"])
              }
            >
              <ControlPill
                label={t(
                  !sourceKind
                    ? "Choose source"
                    : sourceKind === "local"
                      ? "Local directory"
                      : sourceKind === "mtskills"
                        ? "Meituan mtskills"
                        : "Vercel skills",
                )}
                accessibilityLabel={t("Installer type")}
              />
            </Menu>
            <ControlPill
              label={t("Add source")}
              disabled={disabled || !sourceName.trim() || !sourceKind}
              onPress={() => {
                if (disabled || !sourceName.trim() || !sourceKind) return;
                void mutate({
                  type: "source.save",
                  source: {
                    id: `custom-${Date.now()}`,
                    label: sourceName.trim(),
                    kind: sourceKind,
                    enabled: true,
                    executable: "",
                    registry:
                      sourceKind === "mtskills"
                        ? "http://r.npm.sankuai.com"
                        : sourceKind === "skills"
                          ? "https://registry.npmjs.org"
                          : "",
                  },
                }).then((ok) => {
                  if (ok) setSourceName("");
                });
              }}
            />
          </>
        )}
        {tab === "targets" && (
          <>
            {skillTargetGroups(data.targets).map((group) => {
              const unlinked = group.enabled
                ? skillUnlinkedManagedSkills(data.skills, group.directory)
                : [];
              const linkOperations = unlinked.length
                ? skillBatchBindingOperations(
                    unlinked,
                    data.targets,
                    [group.targets[0]!.id],
                    "add",
                    data.incrementalLocationChanges,
                  )
                : null;
              return (
                <View key={group.directory} className="gap-2 border-t border-border-subtle py-4">
                  <View className="flex-row flex-wrap items-center gap-3">
                    <Text className="flex-1 text-foreground">
                      {group.targets
                        .map((target) =>
                          target.id === "directory:shared" ? t("Shared skills") : target.label,
                        )
                        .join(" · ")}
                    </Text>
                    {!group.enabled && (
                      <View
                        className="flex-row items-center gap-1"
                        accessibilityLabel={t("Disabled")}
                      >
                        <SymbolView
                          name="slash.circle"
                          size={16}
                          tintColorClassName="text-foreground-muted"
                        />
                        <Text className="text-xs text-foreground-muted">{t("Disabled")}</Text>
                      </View>
                    )}
                    {!group.shared && !group.hasSkills && (
                      <ControlPill
                        label={t("Remove location")}
                        icon="trash"
                        accessibilityLabel={t("Remove location {name}", {
                          name: group.targets.map((target) => target.label).join(" · "),
                        })}
                        disabled={disabled}
                        onPress={() =>
                          void mutate({ type: "target.remove", targetId: group.targets[0]!.id })
                        }
                      />
                    )}
                    {(group.hasSkills || !group.enabled) && (
                      <Switch
                        accessibilityLabel={t("Enable location {name}", {
                          name: group.targets.map((target) => target.label).join(" · "),
                        })}
                        value={group.enabled}
                        disabled={disabled}
                        onValueChange={(enabled) =>
                          void mutate({
                            type: "target.configure",
                            targetId: group.targets[0]!.id,
                            enabled,
                          })
                        }
                      />
                    )}
                  </View>
                  <Text selectable className="text-xs text-foreground-muted">
                    {group.directory}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {t("{count} managed skills", {
                      count: data.skills.filter((skill) =>
                        skill.bindings.some(
                          (binding) =>
                            group.targets.some((target) => target.id === binding.id) ||
                            binding.directory === group.directory,
                        ),
                      ).length,
                    })}
                  </Text>
                  {linkOperations && linkOperations.length > 0 && (
                    <View className="flex-row">
                      <ControlPill
                        label={gt`Link ${{ count: linkOperations.length }} skills`}
                        disabled={disabled || linkOperations.length > 200}
                        onPress={() => void mutate({ type: "batch", operations: linkOperations })}
                      />
                    </View>
                  )}
                  {group.targets.length > 1 && (
                    <Text className="text-xs text-foreground-muted">
                      {t("This directory is shared by multiple instances.")}
                    </Text>
                  )}
                </View>
              );
            })}
            {Boolean(data.removedTargets?.length) && (
              <View className="gap-2 border-t border-border-subtle py-4">
                <Text className="text-sm font-t3-medium text-foreground">
                  {gt`Removed locations (${{ count: skillTargetGroups(data.removedTargets ?? []).length }})`}
                </Text>
                {skillTargetGroups(data.removedTargets ?? []).map((group) => (
                  <View key={group.directory} className="flex-row items-center gap-3 py-1">
                    <View className="min-w-0 flex-1">
                      <Text className="text-foreground">
                        {group.targets
                          .map((target) =>
                            target.id === "directory:shared" ? t("Shared skills") : target.label,
                          )
                          .join(" · ")}
                      </Text>
                      <Text selectable className="text-xs text-foreground-muted">
                        {group.directory}
                      </Text>
                    </View>
                    <ControlPill
                      label={gt`Restore`}
                      disabled={disabled}
                      onPress={() =>
                        void mutate({
                          type: "target.configure",
                          targetId: group.targets[0]!.id,
                          enabled: true,
                        })
                      }
                    />
                  </View>
                ))}
              </View>
            )}
            <Field label={t("Agent name")} value={label} onChange={setLabel} />
            <Field label={t("Skills directory")} value={directory} onChange={setDirectory} />
            <ControlPill
              label={t("Add usage location")}
              disabled={disabled || !label.trim() || !directory.trim()}
              onPress={() =>
                void mutate({
                  type: "target.save",
                  target: { id: `custom:${directory}`, label, directory },
                }).then((ok) => {
                  if (ok) {
                    setDirectory("");
                    setLabel("");
                  }
                })
              }
            />
          </>
        )}
        {tab === "history" && !data.jobs?.length && (
          <Text className="py-8 text-center text-foreground-muted">{t("No operations yet")}</Text>
        )}
        {tab === "history" &&
          [...(data.jobs ?? [])].reverse().map((job) => (
            <View key={job.id} className="gap-2">
              <Text className="text-foreground">
                {t(skillJobNames[job.input.type])} ·{" "}
                {t(
                  job.status === "completed"
                    ? "Completed"
                    : job.status === "failed"
                      ? "Failed"
                      : job.status === "cancelled"
                        ? "Cancelled"
                        : job.status === "running"
                          ? "Running"
                          : job.status === "waiting"
                            ? "Waiting for idle agents"
                            : "Queued",
                )}{" "}
                ·{" "}
                {data.skills.find((skill) => skill.id === job.skillId)?.name ??
                  (job.input.type === "copy"
                    ? `${job.input.name} → ${job.input.directory}`
                    : job.input.type === "adopt"
                      ? job.input.path
                      : "")}
              </Text>
              <SkillDate value={job.finishedAt ?? job.createdAt} />
              <Text className="text-xs text-foreground-muted">
                {t(
                  job.origin === "schedule"
                    ? "Automatic schedule"
                    : job.origin === "recovery"
                      ? "Recovery"
                      : "Requested",
                )}
                {job.afterDigest && job.afterDigest !== job.beforeDigest
                  ? ` · ${job.beforeDigest?.slice(0, 8) ?? "–"} → ${job.afterDigest.slice(0, 8)}`
                  : ""}
              </Text>
              {job.reason && (
                <Text selectable className="text-danger-foreground">
                  {t(skillFailureMessage(job.reason))}
                  {job.diagnostics ? `\n${job.diagnostics}` : ""}
                </Text>
              )}
              {job.status === "failed" && (
                <View className="flex-row flex-wrap gap-2">
                  {job.input.type === "install" && (
                    <ControlPill
                      label={gt`Edit & retry`}
                      disabled={disabled}
                      onPress={() => {
                        openInstall(job.input as InstallDraft);
                        setTab("skills");
                      }}
                    />
                  )}
                  {job.input.type !== "edit" && (
                    <ControlPill
                      label={t("Retry this operation")}
                      disabled={disabled}
                      onPress={() => void mutate(job.input)}
                    />
                  )}
                </View>
              )}
              {job.input.type === "adopt" &&
                (job.status === "queued" || job.status === "waiting") && (
                  <ControlPill
                    label={t("Cancel adoption")}
                    disabled={disabled}
                    onPress={() => void mutate({ type: "cancel", id: job.id })}
                  />
                )}
            </View>
          ))}
      </ScreenScrollView>
      {selectionActions}
    </View>
  );
}
export function SettingsSkillsRouteScreen() {
  const t = useUiTranslation();
  const { selectedTargets, availableTargets } = useSettingsEnvironmentFilter();
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const environment =
    availableTargets.find((entry) => entry.environmentId === environmentId) ??
    selectedTargets[0] ??
    availableTargets[0];
  return (
    <>
      <SettingsScreen title={t("Skill management")}>
        <View className="border-b border-border-subtle px-5 py-3">
          <Menu
            actions={availableTargets.map((entry) => ({
              id: entry.environmentId,
              title: entry.displayUrl ? `${entry.label} · ${entry.displayUrl}` : entry.label,
              state: entry.environmentId === environment?.environmentId ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) =>
              setEnvironmentId(
                availableTargets.find((entry) => entry.environmentId === nativeEvent.event)
                  ?.environmentId ?? null,
              )
            }
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Choose environment")}
              className="min-h-12 flex-row items-center gap-3"
            >
              <SymbolView name="desktopcomputer" size={22} tintColorClassName="accent-primary" />
              <View className="min-w-0 flex-1 gap-1">
                <Text numberOfLines={1} className="text-sm font-t3-medium text-foreground">
                  {environment?.label ?? t("Choose environment")}
                </Text>
                <Text numberOfLines={1} className="text-xs text-foreground-muted">
                  {environment?.displayUrl ?? t("No environment selected")}
                </Text>
              </View>
              <SymbolView name="chevron.down" size={16} tintColorClassName="accent-icon-subtle" />
            </Pressable>
          </Menu>
        </View>
        {environment ? (
          <EnvironmentSkills
            key={environment.environmentId}
            environmentId={environment.environmentId}
          />
        ) : (
          <Text className="p-5 text-foreground-muted">{t("No environment selected")}</Text>
        )}
      </SettingsScreen>
    </>
  );
}
