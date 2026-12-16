import type { ProjectIconColor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useRef, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import Svg, { parse, Rect, SvgAst, Text, type JsxAST } from "react-native-svg";
import { inlineStyles } from "react-native-svg/css";
import { useResolveClassNames } from "uniwind";

import { resolveSvgImageSize } from "../features/threads/markdownImageSize";
import { countGlyphs, projectIconColorClassNames, type ProjectIconGlyph } from "../lib/projectIcon";

const TILE_SIZE = 48;

type TileContent = ProjectIconGlyph | { readonly kind: "svg"; readonly ast: JsxAST };

interface PendingTile {
  readonly key: string;
  readonly content: TileContent;
  readonly resolve: (uri: string) => void;
  readonly reject: () => void;
}

const tiles = new Map<string, Promise<string>>();
let pendingTiles: ReadonlyArray<PendingTile> = [];
const listeners = new Set<() => void>();

export function projectGlyphKey(glyph: ProjectIconGlyph): string {
  return JSON.stringify(
    glyph.kind === "emoji" ? ["emoji", glyph.emoji] : ["monogram", glyph.text, glyph.color],
  );
}

function decodeGlyphKey(key: string): ProjectIconGlyph {
  const [kind, text, color] = JSON.parse(key) as [string, string, ProjectIconColor];
  return kind === "emoji" ? { kind: "emoji", emoji: text } : { kind: "monogram", text, color };
}

function rasterize(key: string, content: () => TileContent): Promise<string> {
  const existing = tiles.get(key);
  if (existing) return existing;
  let resolve!: (uri: string) => void;
  let reject!: () => void;
  const promise = new Promise<string>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const tile = { key, content: content(), resolve, reject };
  tiles.set(key, promise);
  pendingTiles = [...pendingTiles, tile];
  queueMicrotask(notify);
  return promise;
}

function finish(tile: PendingTile, base64: string | undefined) {
  if (base64) {
    tile.resolve(`data:image/png;base64,${base64.replace(/\s/g, "")}`);
  } else {
    tiles.delete(tile.key);
    tile.reject();
  }
  pendingTiles = pendingTiles.filter((pending) => pending !== tile);
  notify();
}

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

class ProjectGlyphRasterizeError extends Schema.TaggedError<ProjectGlyphRasterizeError>()(
  "ProjectGlyphRasterizeError",
  { key: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not rasterize the project glyph ${this.key}.`;
  }
}

export const projectGlyphImageAtom = Atom.family((key: string) =>
  Atom.make(
    Effect.tryPromise({
      try: () => rasterize(key, () => decodeGlyphKey(key)),
      catch: (cause) => new ProjectGlyphRasterizeError({ key, cause }),
    }),
  ).pipe(Atom.keepAlive, Atom.withLabel(`mobile-project-glyph-image:${key}`)),
);

const SVG_DATA_URL_PREFIX = "data:image/svg+xml;base64,";

export const isSvgDataUrl = (uri: string) => uri.startsWith(SVG_DATA_URL_PREFIX);

function svgTile(uri: string): TileContent {
  const xml = new TextDecoder().decode(
    Uint8Array.from(atob(uri.slice(SVG_DATA_URL_PREFIX.length)), (character) =>
      character.charCodeAt(0),
    ),
  );
  const ast = parse(xml, inlineStyles);
  if (!ast) throw new Error("SVG has no root element");
  // The tile overrides width and height. Keep the drawing's coordinate system when it has no viewBox.
  if (!ast.props.viewBox) {
    const size = resolveSvgImageSize(ast.props);
    if (size) ast.props.viewBox = `0 0 ${size.width} ${size.height}`;
  }
  return { kind: "svg", ast };
}

// Native chip renderers decode only bitmaps, so SVG favicons are drawn to PNG first.
export const projectSvgImageAtom = Atom.family((uri: string) =>
  Atom.make(
    Effect.tryPromise({
      try: () => rasterize(`svg:${uri}`, () => svgTile(uri)),
      catch: (cause) => new ProjectGlyphRasterizeError({ key: uri, cause }),
    }),
  ).pipe(Atom.keepAlive, Atom.withLabel("mobile-project-svg-image")),
);

export function ProjectChipIconRasterizer() {
  const pending = useSyncExternalStore(subscribe, () => pendingTiles);
  return pending.map((tile) => <GlyphCapture key={tile.key} tile={tile} />);
}

function captureTile(svg: Svg, tile: PendingTile) {
  try {
    svg.toDataURL(
      (base64?: string) => finish(tile, base64),
      Platform.OS === "ios" ? { width: TILE_SIZE, height: TILE_SIZE } : undefined,
    );
  } catch {
    finish(tile, undefined);
  }
}

function GlyphCapture(props: { readonly tile: PendingTile }) {
  const started = useRef(false);
  const capture = (svg: Svg | null) => {
    if (!svg || started.current) return;
    started.current = true;
    requestAnimationFrame(() => captureTile(svg, props.tile));
  };
  return (
    <View
      pointerEvents="none"
      style={{ position: "absolute", left: -TILE_SIZE * 4, top: 0, opacity: 0 }}
    >
      {props.tile.content.kind === "svg" ? (
        <SvgAst
          ast={props.tile.content.ast}
          override={{ ref: capture, width: TILE_SIZE, height: TILE_SIZE }}
        />
      ) : (
        <Svg ref={capture} width={TILE_SIZE} height={TILE_SIZE}>
          <GlyphTile glyph={props.tile.content} />
        </Svg>
      )}
    </View>
  );
}

function GlyphTile(props: { readonly glyph: ProjectIconGlyph }) {
  return props.glyph.kind === "emoji" ? (
    <Text x={TILE_SIZE / 2} y={TILE_SIZE * 0.8} textAnchor="middle" fontSize={TILE_SIZE * 0.8}>
      {props.glyph.emoji}
    </Text>
  ) : (
    <MonogramTile text={props.glyph.text} color={props.glyph.color} />
  );
}

function MonogramTile(props: { readonly text: string; readonly color: ProjectIconColor }) {
  const classNames = projectIconColorClassNames(props.color);
  const background = useResolveClassNames(classNames.background);
  const foreground = useResolveClassNames(`font-mono ${classNames.text}`);
  const fontSize = TILE_SIZE * (countGlyphs(props.text) === 1 ? 0.6 : 0.515625);
  return (
    <>
      <Rect
        width={TILE_SIZE}
        height={TILE_SIZE}
        rx={TILE_SIZE * 0.25}
        fill={String(background.backgroundColor)}
      />
      <Text
        x={TILE_SIZE / 2}
        y={TILE_SIZE / 2 + fontSize * 0.36}
        textAnchor="middle"
        fill={String(foreground.color)}
        fontFamily={typeof foreground.fontFamily === "string" ? foreground.fontFamily : undefined}
        fontWeight="700"
        fontSize={fontSize}
      >
        {props.text}
      </Text>
    </>
  );
}
