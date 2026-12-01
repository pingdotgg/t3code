import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import {
  type FaviconColorScheme,
  resolveSvgColorScheme,
} from "@t3tools/shared/projectFaviconColorScheme";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { memo, useSyncExternalStore } from "react";
import { Image, Text, View } from "react-nitro-renderer";
import { ImageLoader } from "react-nitro-renderer/hybrids";

import { projectFaviconUrlAtom } from "../state/assets.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { projectChipColors, useTheme } from "./theme.ts";
import { rasterizeSvg } from "./uikit.ts";

const IDLE_TTL_MS = 60 * 60_000;
// Enough for a 48 pt icon at 3x; the loader scales it down to each view.
const SVG_PIXEL_SIZE = 144;

type ProjectIcon = NonNullable<EnvironmentProject["projectIcon"]>;

class FaviconLoadError extends Schema.TaggedError<FaviconLoadError>()("FaviconLoadError", {
  cause: Schema.Defect(),
}) {}

/** UIImage cannot decode SVG, so SVG favicons are recolored for the scheme and rasterized. */
async function loadFavicon(url: string, scheme: FaviconColorScheme, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Favicon request failed with ${response.status}`);
  if (!(response.headers.get("content-type") ?? "").includes("svg")) {
    return response.arrayBuffer();
  }
  return rasterizeSvg(resolveSvgColorScheme(await response.text(), scheme), SVG_PIXEL_SIZE);
}

// One fetch and one native loader per URL and scheme, however many rows show the project.
// Plain-object keys compare structurally.
const faviconLoader = Atom.family(({ url, scheme }: { url: string; scheme: FaviconColorScheme }) =>
  Atom.make(
    Effect.tryPromise({
      try: (signal) => loadFavicon(url, scheme, signal),
      catch: (cause) => new FaviconLoadError({ cause }),
    }).pipe(Effect.map((bytes) => new ImageLoader(async () => bytes, { allowCaching: true }))),
  ).pipe(Atom.setIdleTTL(IDLE_TTL_MS), Atom.withLabel("project-favicon-loader")),
);

interface FaviconTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly faviconPath: string | null;
  readonly scheme: FaviconColorScheme;
}

const projectFaviconImage = Atom.family(({ scheme, ...target }: FaviconTarget) => {
  const urlAtom = projectFaviconUrlAtom(target);
  return Atom.make((get): ImageLoader | null => {
    const url = get(urlAtom);
    if (url === null || isProjectFaviconFallbackUrl(url)) return null;
    const result = get(faviconLoader({ url, scheme }));
    if (AsyncResult.isSuccess(result)) return result.value;
    if (AsyncResult.isFailure(result)) return null;
    // A re-minted URL keeps showing the icon it replaces while it loads.
    return Option.getOrNull(get.self<ImageLoader | null>());
  }).pipe(Atom.setIdleTTL(IDLE_TTL_MS), Atom.withLabel("project-favicon-image"));
});

interface FaviconStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ImageLoader | null;
}

const NO_FAVICON_STORE: FaviconStore = {
  subscribe: () => () => {},
  getSnapshot: () => null,
};

// Keep one registry subscription per project+scheme so cell recycling never churns Atom.family
// lookups or schedules idle-TTL timers mid-scroll.
const faviconStores = new Map<string, FaviconStore>();

function faviconStoreFor(target: FaviconTarget): FaviconStore {
  const key = `${target.environmentId}\0${target.cwd}\0${target.faviconPath ?? ""}\0${target.scheme}`;
  const existing = faviconStores.get(key);
  if (existing !== undefined) return existing;
  const atom = projectFaviconImage(target);
  let value = appAtomRegistry.get(atom);
  const listeners = new Set<() => void>();
  appAtomRegistry.subscribe(atom, (next) => {
    if (next === value) return;
    value = next;
    for (const listener of listeners) listener();
  });
  const store: FaviconStore = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => value,
  };
  faviconStores.set(key, store);
  return store;
}

const imageLayoutBySize = new Map<number, { readonly width: number; readonly height: number }>();
const imageStyleBySize = new Map<number, { readonly cornerRadius: number }>();
const glyphLayoutBySize = new Map<
  number,
  {
    readonly width: number;
    readonly height: number;
    readonly justifyContent: "center";
    readonly alignItems: "center";
  }
>();

function sizeMetrics(size: number) {
  let imageLayout = imageLayoutBySize.get(size);
  if (imageLayout === undefined) {
    imageLayout = { width: size, height: size };
    imageLayoutBySize.set(size, imageLayout);
  }
  let imageStyle = imageStyleBySize.get(size);
  if (imageStyle === undefined) {
    imageStyle = { cornerRadius: size * 0.16 };
    imageStyleBySize.set(size, imageStyle);
  }
  let glyphLayout = glyphLayoutBySize.get(size);
  if (glyphLayout === undefined) {
    glyphLayout = { width: size, height: size, justifyContent: "center", alignItems: "center" };
    glyphLayoutBySize.set(size, glyphLayout);
  }
  return { imageLayout, imageStyle, glyphLayout };
}

/**
 * apps/mobile's ProjectFavicon: the project's emoji or monogram override, else its favicon,
 * with the automatic monogram while the favicon loads or when it has none.
 */
function ProjectFaviconView(props: {
  readonly environmentId: EnvironmentId;
  readonly projectTitle: string;
  readonly workspaceRoot?: string | null;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIcon | null;
  readonly size: number;
}) {
  const scheme = useTheme().appearance;
  const icon = props.projectIcon ?? null;
  const store =
    icon !== null || !props.workspaceRoot
      ? NO_FAVICON_STORE
      : faviconStoreFor({
          environmentId: props.environmentId,
          cwd: props.workspaceRoot,
          faviconPath: props.faviconPath || null,
          scheme,
        });
  const loader = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { imageLayout, imageStyle, glyphLayout } = sizeMetrics(props.size);
  if (loader === null) {
    return (
      <ProjectGlyph title={props.projectTitle} icon={icon} size={props.size} layout={glyphLayout} />
    );
  }
  return <Image image={loader} resizeMode="contain" layout={imageLayout} style={imageStyle} />;
}

export const ProjectFavicon = memo(ProjectFaviconView);

const monogramStyleCache = new Map<
  string,
  { readonly background: string; readonly cornerRadius: number }
>();

function monogramStyle(background: string, size: number) {
  const key = `${background}:${size}`;
  let style = monogramStyleCache.get(key);
  if (style === undefined) {
    style = { background, cornerRadius: size * 0.25 };
    monogramStyleCache.set(key, style);
  }
  return style;
}

function ProjectGlyph(props: {
  readonly title: string;
  readonly icon: ProjectIcon | null;
  readonly size: number;
  readonly layout: {
    readonly width: number;
    readonly height: number;
    readonly justifyContent: "center";
    readonly alignItems: "center";
  };
}) {
  const { icon, size, layout } = props;
  const colors = projectChipColors(
    props.title,
    icon !== null && "color" in icon ? icon.color : undefined,
  );
  if (icon?.kind === "emoji") {
    return (
      <View layout={layout}>
        <Text fontSize={size * 0.8}>{icon.emoji}</Text>
      </View>
    );
  }
  const text = icon?.kind === "monogram" ? icon.text : projectMonogram(props.title);
  return (
    <View layout={layout} style={monogramStyle(colors.background, size)}>
      <Text
        fontSize={size * ([...text].length === 1 ? 0.6 : 0.515625)}
        fontWeight="bold"
        color={colors.foreground}
        numberOfLines={1}
      >
        {text}
      </Text>
    </View>
  );
}
