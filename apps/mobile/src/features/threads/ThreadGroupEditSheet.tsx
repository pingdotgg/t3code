import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  buildHomeProjectScopes,
  homeProjectIconFallbacksByKey,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { threadGroupActiveProjects } from "@t3tools/client-runtime/state/thread-groups";
import {
  editedThreadGroup,
  groupIconNames,
  groupIconSvg,
  groupIconColorLabels,
  threadGroupSupportsProjectIcons,
} from "@t3tools/client-runtime/thread-group-editor";
import { ProjectIconColor, type ProjectIconOverride, type ThreadGroup } from "@t3tools/contracts";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { SvgXml } from "react-native-svg";

import { ProjectFavicon, ProjectIconGlyphView } from "../../components/ProjectFavicon";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { THREAD_LIST_GROUP_INSETS } from "./thread-list-row-appearance";
import { editThreadGroup, threadGroupDraft } from "./threadGroupActions";

export function ThreadGroupTint(props: {
  readonly color: ProjectIconColor;
  readonly heading?: boolean;
  readonly end: boolean;
}) {
  const { colorScheme } = useControlTheme();
  const enabled = useAtomValue(
    mobilePreferencesAtom,
    (prefs) => AsyncResult.isSuccess(prefs) && prefs.value.sidebarThreadGroupTint === true,
  );
  return enabled ? (
    <View
      pointerEvents="none"
      className="absolute inset-y-0"
      style={{
        opacity: colorScheme === "dark" ? 0.1 : 0.08,
        left: 8 - THREAD_LIST_GROUP_INSETS.marginLeft,
        right: props.heading ? 8 : 8 - THREAD_LIST_GROUP_INSETS.marginLeft,
        backgroundColor: PROJECT_ICON_COLORS[props.color],
        borderTopLeftRadius: props.heading ? 10 : 0,
        borderTopRightRadius: props.heading ? 10 : 0,
        borderBottomLeftRadius: props.end ? 10 : 0,
        borderBottomRightRadius: props.end ? 10 : 0,
      }}
    />
  ) : null;
}

export function ThreadGroupIcon({ icon, size }: { icon: ProjectIconOverride; size: number }) {
  return icon.kind === "lucide" ? (
    <SvgXml xml={groupIconSvg(icon)} width={size} height={size} />
  ) : (
    <ProjectIconGlyphView glyph={icon} size={size} />
  );
}

export function ThreadGroupEditSheet({ route }: StaticScreenProps<ThreadGroup>) {
  const group = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const projectGroupingMode = useAtomValue(mobilePreferencesAtom, (prefs) =>
    AsyncResult.isSuccess(prefs) ? (prefs.value.projectGroupingMode ?? "repository") : "repository",
  );
  const environmentLabelsById = useSavedEnvironmentLabels();
  const canUseProjectIcons = useMemo(
    () =>
      threadGroupSupportsProjectIcons(
        group.id,
        threads,
        (environmentId) =>
          serverConfigs.get(environmentId)?.environment.capabilities.threadGroupProjectIcons ===
          true,
      ),
    [group.id, threads, serverConfigs],
  );
  const projectIconFallbacksByKey = useMemo(
    () =>
      homeProjectIconFallbacksByKey(
        buildHomeProjectScopes({ projects, environmentId: null, projectGroupingMode }, m),
      ),
    [projects, projectGroupingMode, m],
  );
  const activeProjects = useMemo(() => {
    if (!canUseProjectIcons) return [];
    const projectByKey = new Map(
      projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
    );
    return threadGroupActiveProjects({
      groupId: group.id,
      threads,
      projects: projectByKey,
      environmentLabel: (environmentId) => environmentLabelsById.get(environmentId) ?? null,
    });
  }, [canUseProjectIcons, group.id, threads, projects, environmentLabelsById]);
  const [draft, setDraft] = useState(() => threadGroupDraft(group));
  const [search, setSearch] = useState("");
  const next = editedThreadGroup(draft);
  const previewProject = next?.iconProject
    ? (activeProjects.find(
        (entry) =>
          entry.environmentId === next.iconProject?.environmentId &&
          entry.projectId === next.iconProject?.projectId,
      )?.project ?? null)
    : null;
  const modes = [
    { value: "lucide", label: gt`Icon` },
    { value: "emoji", label: gt`Emoji` },
    { value: "monogram", label: gt`Monogram` },
  ] as const;
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide" ? gt`Search` : draft.mode === "emoji" ? gt`Emoji` : gt`Letters`;
  const inputStyle = "min-h-12 rounded-xl bg-subtle px-4 text-base";
  const names = draft.mode === "lucide" ? groupIconNames(search) : [];
  const hasIcon =
    draft.mode === "project"
      ? draft.iconProject !== undefined
      : draft.mode !== "lucide" || draft.iconName !== undefined;
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`Edit group`}
          onCancel={() => navigation.goBack()}
          confirm={{
            label: gt`Save`,
            disabled: !next,
            onPress: () => {
              if (!next) return;
              editThreadGroup(draft, m);
              navigation.goBack();
            },
          }}
        />
      }
      footer={
        hasIcon ? (
          <Button
            fullWidth
            tone="text"
            label={gt`Remove icon`}
            onPress={() =>
              setDraft({ ...draft, mode: "lucide", iconName: undefined, iconProject: undefined })
            }
          />
        ) : null
      }
    >
      <View className="flex-row items-center gap-3">
        {next?.icon ? (
          <ThreadGroupIcon icon={next.icon} size={28} />
        ) : previewProject ? (
          <ProjectFavicon
            environmentId={previewProject.environmentId}
            projectTitle={previewProject.title}
            workspaceRoot={previewProject.workspaceRoot}
            faviconPath={previewProject.faviconPath}
            projectIcon={previewProject.projectIcon}
            fallbackProjects={projectIconFallbacksByKey.get(
              `${previewProject.environmentId}:${previewProject.id}`,
            )}
            size={28}
          />
        ) : null}
        <AppTextInput
          className={`${inputStyle} flex-1`}
          accessibilityLabel={gt`Group name`}
          placeholder={gt`Group name`}
          maxLength={80}
          value={draft.name}
          onChangeText={(name) => setDraft({ ...draft, name })}
        />
      </View>
      {activeProjects.length > 0 ? (
        <View className="gap-2">
          <AppText className="text-xs font-t3-medium text-foreground-muted">
            {gt`Projects in group`}
          </AppText>
          <View className="flex-row flex-wrap gap-2">
            {activeProjects.map((entry) => {
              const selected =
                draft.mode === "project" &&
                draft.iconProject?.environmentId === entry.environmentId &&
                draft.iconProject?.projectId === entry.projectId;
              const label = entry.environmentLabel
                ? `${entry.project.title} (${entry.environmentLabel})`
                : entry.project.title;
              return (
                <Pressable
                  key={`${entry.environmentId}:${entry.projectId}`}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected }}
                  className={
                    selected
                      ? "min-h-[44px] flex-row items-center gap-2 rounded-xl border border-foreground/30 bg-subtle px-3"
                      : "min-h-[44px] flex-row items-center gap-2 rounded-xl border border-border px-3"
                  }
                  onPress={() =>
                    setDraft({
                      ...draft,
                      mode: "project",
                      iconProject: {
                        environmentId: entry.environmentId,
                        projectId: entry.projectId,
                      },
                    })
                  }
                >
                  <ProjectFavicon
                    environmentId={entry.project.environmentId}
                    projectTitle={entry.project.title}
                    workspaceRoot={entry.project.workspaceRoot}
                    faviconPath={entry.project.faviconPath}
                    projectIcon={entry.project.projectIcon}
                    fallbackProjects={projectIconFallbacksByKey.get(
                      `${entry.environmentId}:${entry.projectId}`,
                    )}
                    size={18}
                  />
                  <AppText className="max-w-[180px] text-sm font-t3-medium" numberOfLines={1}>
                    {entry.project.title}
                  </AppText>
                  {entry.environmentLabel ? (
                    <AppText
                      className="max-w-[100px] text-xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {entry.environmentLabel}
                    </AppText>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
      <SegmentedControl
        options={modes}
        selected={draft.mode === "project" ? undefined : draft.mode}
        onSelect={(mode) => setDraft({ ...draft, mode })}
      />
      {draft.mode !== "project" ? (
        <>
          <AppTextInput
            key={draft.mode}
            className={inputStyle}
            autoCorrect={false}
            autoCapitalize="none"
            accessibilityLabel={inputLabel}
            placeholder={inputLabel}
            value={draft.mode === "lucide" ? search : draft[field]}
            onChangeText={(value) =>
              draft.mode === "lucide" ? setSearch(value) : setDraft({ ...draft, [field]: value })
            }
          />
          {draft.mode !== "emoji" ? (
            <View className="flex-row flex-wrap">
              {ProjectIconColor.literals.map((color) => (
                <Pressable
                  key={color}
                  accessibilityRole="button"
                  accessibilityLabel={m(groupIconColorLabels[color])}
                  accessibilityState={{ selected: draft.color === color }}
                  className="size-[44px] items-center justify-center"
                  onPress={() =>
                    setDraft({ ...draft, color, iconName: draft.iconName ?? "folder-code" })
                  }
                >
                  <View
                    className="size-8 items-center justify-center rounded-full"
                    style={{
                      borderColor: PROJECT_ICON_COLORS[color],
                      borderWidth: draft.color === color ? 2 : 0,
                    }}
                  >
                    <View
                      className="size-6 rounded-full"
                      style={{ backgroundColor: PROJECT_ICON_COLORS[color] }}
                    />
                  </View>
                </Pressable>
              ))}
            </View>
          ) : null}
          {draft.mode === "lucide" ? (
            <View className="flex-row flex-wrap">
              {names.length === 0 ? (
                <AppText className="text-sm text-foreground-muted">{gt`No results`}</AppText>
              ) : null}
              {names.map((name) => (
                <Pressable
                  key={name}
                  accessibilityRole="button"
                  accessibilityLabel={name}
                  accessibilityState={{ selected: draft.iconName === name }}
                  className={
                    draft.iconName === name
                      ? "size-[44px] items-center justify-center rounded-xl bg-subtle"
                      : "size-[44px] items-center justify-center"
                  }
                  onPress={() => setDraft({ ...draft, iconName: name })}
                >
                  <ThreadGroupIcon icon={{ kind: "lucide", name, color: draft.color }} size={22} />
                </Pressable>
              ))}
            </View>
          ) : null}
        </>
      ) : null}
    </FitSheet>
  );
}
