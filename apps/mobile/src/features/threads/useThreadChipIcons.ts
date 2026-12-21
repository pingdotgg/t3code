import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { memberIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ComposerContextRecord, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import type { FaviconColorScheme } from "../../lib/projectFaviconColorScheme";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { buildHomeProjectScopes, type HomeProjectScope } from "../home/homeThreadList";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { threadChipTargets, type ThreadChipTarget } from "../../lib/enrichedLinkPresentation";
import { resolveProjectChipIcon } from "../../lib/projectIcon";
import { readProjectChipImage } from "../../native/ProjectChipIconImages";
import { projectFaviconUrlAtom } from "../../state/assets";
import { resolveThreadLink } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  resolveMobileProjectGroupingSettings,
} from "../../state/project-grouping.logic";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

const projectGroupingModeAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? resolveMobileProjectGroupingSettings(preferences.value).sidebarProjectGroupingMode
    : DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS.sidebarProjectGroupingMode;
}).pipe(Atom.withLabel("mobile-project-grouping-mode"));

function homeProjectIconFallbacksByKey(scopes: ReadonlyArray<HomeProjectScope>) {
  return new Map(
    scopes.flatMap((scope) =>
      scope.projects.flatMap((project) => {
        const fallbacks = memberIconFallbacks(scope.projects, scope.representative, project);
        return fallbacks.length > 0
          ? [[`${project.environmentId}:${project.id}`, fallbacks] as const]
          : [];
      }),
    ),
  );
}

// The thread list's per-checkout fallbacks for one environment filter, shared so chips match its rows.
const projectIconFallbacksByKeyAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    return homeProjectIconFallbacksByKey(
      buildHomeProjectScopes({
        projects: get(environmentProjects.projectsAtom),
        environmentId,
        projectGroupingMode: get(projectGroupingModeAtom),
      }),
    );
  }).pipe(Atom.withLabel(`mobile-project-icon-fallbacks:${environmentId ?? "all"}`)),
);

const threadListEnvironmentFilterAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.threadListFilters?.environmentId ?? null)
    : null;
}).pipe(Atom.withLabel("mobile-thread-list-environment-filter"));

const threadProjectChipIconAtom = Atom.family((ref: ScopedThreadRef) =>
  Atom.make((get) => {
    const metadata =
      get(environmentThreadShells.threadWorkspaceAtom(ref)) ??
      AsyncResult.getOrElse(
        get(
          orchestrationEnvironment.threadLinkMetadata({
            environmentId: ref.environmentId,
            input: { threadIds: [ref.threadId] },
          }),
        ),
        () => null,
      )?.[ref.threadId];
    const project = metadata?.projectId
      ? get(
          environmentProjects.projectAtom({
            environmentId: ref.environmentId,
            projectId: metadata.projectId,
          }),
        )
      : null;
    if (!project) return null;
    const filter = get(threadListEnvironmentFilterAtom);
    const fallbacks = get(
      projectIconFallbacksByKeyAtom(filter === project.environmentId ? filter : null),
    ).get(`${project.environmentId}:${project.id}`);
    return resolveProjectChipIcon(
      project,
      get(serverEnvironment.configValueAtom(ref.environmentId))?.scratchWorkspaceRoot,
      (source) =>
        get(
          projectFaviconUrlAtom({
            environmentId: source.environmentId,
            cwd: source.workspaceRoot,
            faviconPath: source.faviconPath,
          }),
        ),
      fallbacks,
    );
  }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-thread-project-chip-icon")),
);

const EMPTY_THREAD_CHIP_ICONS: ReadonlyMap<string, string> = new Map();
const EMPTY_THREAD_CHIP_ICONS_ATOM = Atom.make(EMPTY_THREAD_CHIP_ICONS).pipe(
  Atom.withLabel("mobile-thread-chip-icons:empty"),
);

const threadChipIconAtom = Atom.family(
  (chip: { readonly scheme: FaviconColorScheme; readonly target: ThreadChipTarget }) =>
    Atom.make((get) => {
      const { target } = chip;
      const link = target.link ? parseThreadLinkHref(target.href) : null;
      const ref =
        (link ? resolveThreadLink(get, link, target.environmentId) : null) ??
        scopeThreadRef(target.environmentId, target.threadId);
      const icon = get(threadProjectChipIconAtom(ref));
      return icon && readProjectChipImage(get, icon, chip.scheme);
    }).pipe(Atom.withLabel("mobile-thread-chip-icon")),
);

const threadChipIconsAtom = Atom.family(
  ({
    scheme,
    targets,
  }: {
    readonly scheme: FaviconColorScheme;
    readonly targets: ReadonlyArray<ThreadChipTarget>;
  }) => {
    // Every link's answer reruns the read below, so it only collects what each link resolved.
    const chips = targets.map(
      (target) => [target.href, threadChipIconAtom({ scheme, target })] as const,
    );
    return Atom.make((get) => {
      const icons = new Map<string, string>();
      for (const [href, icon] of chips) {
        const uri = get(icon);
        if (uri) icons.set(href, uri);
      }
      return icons;
    }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-thread-chip-icons"));
  },
);

export function useThreadChipIcons(
  environmentId: EnvironmentId,
  markdown: string,
  records?: ReadonlyArray<ComposerContextRecord>,
): ReadonlyMap<string, string> {
  const { themeAppearance } = useAppearancePreferences();
  const targets = threadChipTargets(environmentId, markdown, records);
  return useAtomValue(
    targets.length === 0
      ? EMPTY_THREAD_CHIP_ICONS_ATOM
      : threadChipIconsAtom({ scheme: themeAppearance, targets }),
  );
}
