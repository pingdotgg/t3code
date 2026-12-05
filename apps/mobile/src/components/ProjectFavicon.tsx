import { useGT } from "gt-react-native";
import { SymbolView } from "./ui/AppSymbol";
import { AppText } from "./ui/AppText";
import { Image } from "expo-image";
import { memo, useLayoutEffect, useMemo, useState } from "react";
import { View } from "react-native";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectIconOverride } from "@t3tools/contracts";
import {
  getProjectFaviconCacheKey,
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useHomeRowFirstPaintReady } from "../features/home/home-first-paint-gate";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { projectFaviconUrlAtom } from "../state/assets";
import { peekProjectFaviconDataUrlSync } from "../lib/projectFaviconDatabaseCache";
import {
  countGlyphs,
  projectAutoMonogram,
  projectIconColorClassNames,
  resolveProjectIconGlyph,
  resolveProjectIconSymbol,
  type ProjectIconGlyph,
} from "../lib/projectIcon";
import { resolveProjectFaviconColorScheme } from "@t3tools/shared/projectFaviconColorScheme";

import {
  beginProjectFaviconRequest,
  createProjectFaviconRequest,
  hasLoadedProjectFavicon,
  markProjectFaviconFailed,
  markProjectFaviconLoaded,
} from "../lib/projectFaviconRequests";

const EMPTY_FAVICON_URL = Atom.make<string | null>(null);

export const ProjectFavicon = memo(function ProjectFavicon(props: {
  readonly environmentId: EnvironmentId;
  readonly open?: boolean;
  readonly size?: number;
  readonly projectTitle: string;
  readonly workspaceRoot?: string | null;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  /** Projects whose icon to show, in order, when this project has none. */
  readonly fallbackProjects?: ReadonlyArray<ProjectFaviconSource>;
}) {
  const size = props.size ?? 42;
  const symbol = resolveProjectIconSymbol(props.projectIcon);
  const glyph = resolveProjectIconGlyph(props.projectIcon, props.projectTitle);
  const firstPaintReady = useHomeRowFirstPaintReady();
  const needsFavicon = props.workspaceRoot != null && symbol === null && glyph === null;
  const cachedFaviconUrl = needsFavicon
    ? peekProjectFaviconDataUrlSync({
        environmentId: props.environmentId,
        cwd: props.workspaceRoot,
        faviconPath: props.faviconPath,
      })
    : null;
  const liveFaviconUrl = useAtomValue(
    !firstPaintReady || !needsFavicon
      ? EMPTY_FAVICON_URL
      : projectFaviconUrlAtom({
          environmentId: props.environmentId,
          cwd: props.workspaceRoot,
          faviconPath: props.faviconPath,
        }),
  );
  const faviconUrl = liveFaviconUrl ?? cachedFaviconUrl;
  const renderableFaviconUrl = isProjectFaviconFallbackUrl(faviconUrl) ? null : faviconUrl;
  const resourceKey = props.workspaceRoot
    ? getProjectFaviconResourceKey(props.environmentId, props.workspaceRoot, props.faviconPath)
    : null;
  // Key remote images by revision so token rotation reuses the cache while changed icons reload.
  const cacheKey =
    renderableFaviconUrl && props.workspaceRoot
      ? renderableFaviconUrl.startsWith("data:")
        ? resourceKey
        : getProjectFaviconCacheKey(props.environmentId, props.workspaceRoot, renderableFaviconUrl)
      : null;

  if (symbol !== null) {
    return (
      <SymbolView
        name={symbol.name}
        size={size}
        tintColorClassName={projectIconColorClassNames(symbol.color).tint}
        type="monochrome"
      />
    );
  }

  if (glyph !== null) {
    return <ProjectIconGlyphView glyph={glyph} size={size} />;
  }

  if (renderableFaviconUrl === null && props.fallbackProjects?.length) {
    return (
      <FallbackProjectFavicon
        projects={props.fallbackProjects}
        projectTitle={props.projectTitle}
        size={size}
        open={props.open}
      />
    );
  }

  return (
    <ProjectFaviconImage
      key={resourceKey}
      cacheKey={cacheKey}
      cachedDataUrl={cachedFaviconUrl}
      faviconUrl={renderableFaviconUrl}
      open={props.open}
      projectTitle={props.projectTitle}
      size={size}
    />
  );
});

type ProjectFaviconSource = Pick<
  EnvironmentProject,
  "environmentId" | "workspaceRoot" | "faviconPath" | "projectIcon"
>;

function FallbackProjectFavicon(props: {
  readonly projects: ReadonlyArray<ProjectFaviconSource>;
  readonly projectTitle: string;
  readonly size: number;
  readonly open: boolean | undefined;
}) {
  const [project, ...laterProjects] = props.projects;
  if (!project) return null;
  return (
    <ProjectFavicon
      environmentId={project.environmentId}
      workspaceRoot={project.workspaceRoot}
      faviconPath={project.faviconPath}
      projectIcon={project.projectIcon}
      projectTitle={props.projectTitle}
      size={props.size}
      fallbackProjects={laterProjects}
      {...(props.open === undefined ? {} : { open: props.open })}
    />
  );
}

function ProjectIconGlyphView(props: { readonly glyph: ProjectIconGlyph; readonly size: number }) {
  const { glyph, size } = props;
  if (glyph.kind === "emoji") {
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <AppText
          allowFontScaling={false}
          style={{
            fontSize: size * 0.8,
            lineHeight: size,
            textAlign: "center",
            includeFontPadding: false,
          }}
        >
          {glyph.emoji}
        </AppText>
      </View>
    );
  }

  const colors = projectIconColorClassNames(glyph.color);
  return (
    <View
      className={colors.background}
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.25,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <AppText
        allowFontScaling={false}
        numberOfLines={1}
        className={`font-mono ${colors.text}`}
        style={{
          fontWeight: "700",
          fontSize: size * (countGlyphs(glyph.text) === 1 ? 0.6 : 0.515625),
          lineHeight: size,
          textAlign: "center",
          includeFontPadding: false,
        }}
      >
        {glyph.text}
      </AppText>
    </View>
  );
}

function ProjectFaviconImage(props: {
  readonly cacheKey: string | null;
  readonly cachedDataUrl: string | null;
  readonly faviconUrl: string | null;
  readonly open?: boolean;
  readonly projectTitle: string;
  readonly size: number;
}) {
  const gt = useGT();
  const isDataUri = props.faviconUrl?.startsWith("data:") === true;
  const faviconRequest = createProjectFaviconRequest(props.cacheKey, props.faviconUrl);
  // Registers with the module-level loader before the Image's native onLoad/onError can fire,
  // so stale loads for a superseded URL under the same cacheKey are ignored.
  // Inline data URIs render already-loaded and do not need request tracking.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks this favicon URL as the current request in the module registry before the native Image reports load or error
  useLayoutEffect(() => {
    if (faviconRequest === null || isDataUri) return;
    return beginProjectFaviconRequest(faviconRequest);
  }, [faviconRequest, isDataUri]);

  const [trackedCacheKey, setTrackedCacheKey] = useState(props.cacheKey);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(() =>
    isDataUri || hasLoadedProjectFavicon(props.cacheKey) ? "loaded" : "loading",
  );
  if (trackedCacheKey !== props.cacheKey) {
    setTrackedCacheKey(props.cacheKey);
    setStatus(isDataUri || hasLoadedProjectFavicon(props.cacheKey) ? "loaded" : "loading");
  }

  const { themeAppearance } = useAppearancePreferences();
  const requestFaviconUrl = faviconRequest?.faviconUrl;
  const inlineFaviconUrl = useMemo(
    () =>
      requestFaviconUrl?.startsWith("data:")
        ? resolveProjectFaviconColorScheme(requestFaviconUrl, themeAppearance)
        : null,
    [requestFaviconUrl, themeAppearance],
  );
  const resolvedCachedDataUrl = useMemo(
    () =>
      props.cachedDataUrl?.startsWith("data:")
        ? resolveProjectFaviconColorScheme(props.cachedDataUrl, themeAppearance)
        : null,
    [props.cachedDataUrl, themeAppearance],
  );

  const hasCachedFallback = resolvedCachedDataUrl !== null;
  const showImage = faviconRequest !== null && (status === "loaded" || hasCachedFallback);
  const fallbackGlyph = showImage ? null : projectAutoMonogram(props.projectTitle);

  return (
    <View
      style={{
        width: props.size,
        height: props.size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {showImage ? null : fallbackGlyph ? (
        <ProjectIconGlyphView glyph={fallbackGlyph} size={props.size} />
      ) : (
        <SymbolView
          name={{ ios: "folder.fill", android: props.open ? "folder_open" : "folder" }}
          size={props.size}
          tintColorClassName={"accent-icon-subtle"}
          type="monochrome"
        />
      )}

      {faviconRequest !== null ? (
        <Image
          source={
            inlineFaviconUrl !== null
              ? { uri: inlineFaviconUrl }
              : status === "error" && resolvedCachedDataUrl !== null
                ? { uri: resolvedCachedDataUrl }
                : { uri: faviconRequest.faviconUrl, cacheKey: faviconRequest.cacheKey }
          }
          {...(inlineFaviconUrl === null && resolvedCachedDataUrl !== null
            ? { placeholder: { uri: resolvedCachedDataUrl } }
            : {})}
          cachePolicy={inlineFaviconUrl !== null ? "memory" : "memory-disk"}
          recyclingKey={faviconRequest.cacheKey}
          accessibilityLabel={gt`${{ projectTitle: props.projectTitle }} favicon`}
          style={{
            width: props.size,
            height: props.size,
            borderRadius: props.size * 0.16,
            ...(showImage ? {} : { position: "absolute" as const, opacity: 0 }),
          }}
          contentFit="contain"
          onLoad={
            isDataUri
              ? undefined
              : () => {
                  if (status === "error" && resolvedCachedDataUrl !== null) return;
                  if (!markProjectFaviconLoaded(faviconRequest)) return;
                  setStatus("loaded");
                }
          }
          onError={() => {
            if (!isDataUri && !markProjectFaviconFailed(faviconRequest)) return;
            setStatus("error");
          }}
        />
      ) : null}
    </View>
  );
}
