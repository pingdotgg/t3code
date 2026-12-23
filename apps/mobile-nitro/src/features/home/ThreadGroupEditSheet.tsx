import { useAtomValue } from "@effect/atom-react";
import {
  buildHomeProjectScopes,
  homeProjectIconFallbacksByKey,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { threadGroupActiveProjects } from "@t3tools/client-runtime/state/thread-groups";
import {
  editedThreadGroup,
  groupIconColorLabels,
  groupIconNames,
  groupIconSvg,
  threadGroupSupportsProjectIcons,
} from "@t3tools/client-runtime/thread-group-editor";
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Image, Text, TextInput, View } from "nitro-ui-renderer";
import { useMemo, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { environmentServerConfigsAtom, workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ProjectFavicon, ThreadGroupGlyph } from "../../ui/ProjectFavicon.tsx";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { editThreadGroup, threadGroupDraft } from "./threadGroupActions.ts";

export function ThreadGroupTint(props: {
  readonly color: ProjectIconColor;
  readonly heading?: boolean;
  readonly end: boolean;
  readonly inset?: number;
}) {
  const enabled = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  const theme = useTheme();
  const inset = props.inset ?? 8;
  return enabled ? (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", left: inset, right: inset, top: 0, bottom: 0 }}
      style={{
        background: PROJECT_ICON_COLORS[props.color] + (theme.appearance === "dark" ? "1a" : "14"),
        cornerRadius: props.heading || props.end ? 10 : 0,
        maskedCorners: [
          ...(props.heading ? (["topLeft", "topRight"] as const) : []),
          ...(props.end ? (["bottomLeft", "bottomRight"] as const) : []),
        ],
      }}
    />
  ) : null;
}

export function ThreadGroupIcon({ icon, size }: { icon: ProjectIconOverride; size: number }) {
  if (icon.kind !== "lucide") return <ThreadGroupGlyph icon={icon} size={size} />;
  const uri = "data:image/svg+xml," + encodeURIComponent(groupIconSvg(icon));
  return <Image image={svgImageLoaderFor(uri, size * 3)} layout={{ width: size, height: size }} />;
}

const tile = { width: 44, height: 44, justifyContent: "center", alignItems: "center" } as const;
const grid = { flexDirection: "row", flexWrap: "wrap" } as const;
const projectChips = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;

export function ThreadGroupEditSheet() {
  const group = useRoute().params as DetailRoutes["ThreadGroupEdit"];
  const navigation = useNavigation();
  const theme = useTheme();
  const m = useMessages();
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const projectGroupingMode = useAtomValue(preferencesAtom, (prefs) => prefs.projectGroupingMode);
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
    const environmentLabels = new Map(
      environments.map((entry) => [entry.environmentId, entry.environmentLabel]),
    );
    return threadGroupActiveProjects({
      groupId: group.id,
      threads,
      projects: projectByKey,
      environmentLabel: (environmentId) => environmentLabels.get(environmentId) ?? null,
    });
  }, [canUseProjectIcons, group.id, threads, projects, environments]);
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
  const previewFallbacks = previewProject
    ? projectIconFallbacksByKey.get(`${previewProject.environmentId}:${previewProject.id}`)
    : undefined;
  const modes = [
    { value: "lucide", label: m(msg("Icon")) },
    { value: "emoji", label: m(msg("Emoji")) },
    { value: "monogram", label: m(msg("Monogram")) },
  ] as const;
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide"
      ? m(msg("Search"))
      : draft.mode === "emoji"
        ? m(msg("Emoji"))
        : m(msg("Letters"));
  const names = draft.mode === "lucide" ? groupIconNames(search) : [];
  const hasIcon =
    draft.mode === "project"
      ? draft.iconProject !== undefined
      : draft.mode !== "lucide" || draft.iconName !== undefined;
  const tileButton = (title: string, selected: boolean, onPress: () => void) => (
    <MenuOverlay
      items={[]}
      onSelect={() => {}}
      onPress={onPress}
      accessibilityTitle={
        selected ? m(msg`${{ title }} (selected)`) : m(msg`${{ title }} (not selected)`)
      }
    />
  );
  const inputStyle = { background: theme.inputBackground, cornerRadius: 12 };
  return (
    <ScrollPage lazy gap={14} paddingHorizontal={20} paddingTop={16} paddingBottom={32}>
      <View
        layout={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12 }}
        style={inputStyle}
      >
        {next?.icon ? (
          <ThreadGroupIcon icon={next.icon} size={28} />
        ) : previewProject ? (
          <ProjectFavicon
            environmentId={previewProject.environmentId}
            projectTitle={previewProject.title}
            workspaceRoot={previewProject.workspaceRoot}
            faviconPath={previewProject.faviconPath}
            projectIcon={previewProject.projectIcon}
            {...(previewFallbacks === undefined ? {} : { fallbackProjects: previewFallbacks })}
            size={28}
          />
        ) : null}
        <TextInput
          layout={{ flex: 1, height: 48 }}
          placeholder={m(msg("Group name"))}
          defaultValue={draft.name}
          onTextChanged={({ text }) => setDraft({ ...draft, name: text })}
        />
      </View>
      {activeProjects.length > 0 ? (
        <View layout={{ gap: 8 }}>
          <Text color={theme.muted} fontSize={12} fontWeight="medium">
            {m(msg("Projects in group"))}
          </Text>
          <View layout={projectChips}>
            {activeProjects.map((entry) => {
              const selected =
                draft.mode === "project" &&
                draft.iconProject?.environmentId === entry.environmentId &&
                draft.iconProject?.projectId === entry.projectId;
              const label = entry.environmentLabel
                ? `${entry.project.title} (${entry.environmentLabel})`
                : entry.project.title;
              const fallbacks = projectIconFallbacksByKey.get(
                `${entry.environmentId}:${entry.projectId}`,
              );
              return (
                <View
                  key={`${entry.environmentId}:${entry.projectId}`}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    minHeight: 44,
                    paddingHorizontal: 12,
                    borderWidth: selected ? 1.5 : 1,
                  }}
                  style={{
                    background: selected ? theme.inputBackground : undefined,
                    borderColor: selected ? theme.foreground : theme.separator,
                    cornerRadius: 12,
                  }}
                >
                  <ProjectFavicon
                    environmentId={entry.project.environmentId}
                    projectTitle={entry.project.title}
                    workspaceRoot={entry.project.workspaceRoot}
                    faviconPath={entry.project.faviconPath}
                    projectIcon={entry.project.projectIcon}
                    {...(fallbacks === undefined ? {} : { fallbackProjects: fallbacks })}
                    size={18}
                  />
                  <Text
                    color={theme.foreground}
                    fontSize={14}
                    fontWeight="medium"
                    numberOfLines={1}
                    layout={{ maxWidth: 180 }}
                  >
                    {entry.project.title}
                  </Text>
                  {entry.environmentLabel ? (
                    <Text
                      color={theme.muted}
                      fontSize={12}
                      numberOfLines={1}
                      layout={{ maxWidth: 100 }}
                    >
                      {entry.environmentLabel}
                    </Text>
                  ) : null}
                  {tileButton(label, selected, () =>
                    setDraft({
                      ...draft,
                      mode: "project",
                      iconProject: {
                        environmentId: entry.environmentId,
                        projectId: entry.projectId,
                      },
                    }),
                  )}
                </View>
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
          <View layout={{ paddingHorizontal: 12 }} style={inputStyle}>
            <TextInput
              key={draft.mode}
              layout={{ height: 48 }}
              placeholder={inputLabel}
              defaultValue={draft.mode === "lucide" ? search : draft[field]}
              onTextChanged={({ text }) =>
                draft.mode === "lucide" ? setSearch(text) : setDraft({ ...draft, [field]: text })
              }
            />
          </View>
          {draft.mode !== "emoji" ? (
            <View layout={grid}>
              {ProjectIconColor.literals.map((color) => (
                <View key={color} layout={tile}>
                  <View
                    layout={{
                      width: 32,
                      height: 32,
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: draft.color === color ? 2 : 0,
                    }}
                    style={{ borderColor: PROJECT_ICON_COLORS[color], cornerRadius: 16 }}
                  >
                    <View
                      layout={{ width: 24, height: 24 }}
                      style={{ cornerRadius: 12, background: PROJECT_ICON_COLORS[color] }}
                    />
                  </View>
                  {tileButton(m(groupIconColorLabels[color]), draft.color === color, () =>
                    setDraft({ ...draft, color, iconName: draft.iconName ?? "folder-code" }),
                  )}
                </View>
              ))}
            </View>
          ) : null}
          {draft.mode === "lucide" ? (
            <View layout={grid}>
              {names.length === 0 ? (
                <Text color={theme.muted} fontSize={14}>
                  {m(msg("No results"))}
                </Text>
              ) : null}
              {names.map((name) => (
                <View key={name} layout={tile} style={draft.iconName === name ? inputStyle : {}}>
                  <ThreadGroupIcon icon={{ kind: "lucide", name, color: draft.color }} size={22} />
                  {tileButton(name, draft.iconName === name, () =>
                    setDraft({ ...draft, iconName: name }),
                  )}
                </View>
              ))}
            </View>
          ) : null}
        </>
      ) : null}
      {hasIcon ? (
        <Button
          fullWidth
          tone="text"
          label={m(msg("Remove icon"))}
          onPress={() =>
            setDraft({ ...draft, mode: "lucide", iconName: undefined, iconProject: undefined })
          }
        />
      ) : null}
      <Button
        label={m(msg("Save"))}
        fullWidth
        disabled={!next}
        onPress={() => {
          if (!next) return;
          editThreadGroup(draft);
          navigation.goBack();
        }}
      />
      <Button label={m(msg("Cancel"))} tone="text" onPress={() => navigation.goBack()} />
    </ScrollPage>
  );
}
