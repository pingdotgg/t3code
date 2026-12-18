/**
 * Where each implementation of a model was written: the `toLayer` call that
 * made it. Recorded when `toLayer` is called and carried by the Layer it
 * returns, so whoever builds a model's Layer can read, for each policy,
 * projection and saga, the call that provides it. `Verify` reads the code at
 * that call: it follows exactly the implementations the Layer holds, wherever
 * their files are.
 *
 * Only where a model is built to be tested: a bundle is built with
 * `__ALCHEMY_RUNTIME__` folded to `true`, which leaves `toLayer` returning its
 * Layer as it is and none of this in the deployed code.
 *
 * @module
 */
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/** The place of a `toLayer` call in its file. */
export interface Site {
  readonly file: string;
  /** 1-based, as a stack trace gives them. */
  readonly line: number;
  readonly column: number;
}

/** What a model is made of that a Layer implements. */
export type Kind = "Policy" | "Projection" | "Saga";

const FRAME = /((?:file:\/\/)?\/[^\s():]+\.[cm]?[jt]sx?)(?:\?[^\s():]*)?:(\d+):(\d+)/;

/**
 * The file that called `toLayer`, from a stack captured in this file: the
 * first frame outside this package and outside any dependency. The stack's
 * own first frame is this file, which says where the package is.
 */
export const siteOf = (stack: string | undefined): Site | undefined => {
  let own: string | undefined;
  for (const line of (stack ?? "").split("\n").slice(1)) {
    const match = FRAME.exec(line);
    if (!match) continue;
    const file = match[1]!.startsWith("file://") ? decodeURI(match[1]!.slice(7)) : match[1]!;
    own ??= file.slice(0, file.lastIndexOf("/") + 1);
    if (file.startsWith(own) || file.includes("/node_modules/")) continue;
    return { file, line: Number(match[2]), column: Number(match[3]) };
  }
  return undefined;
};

const keyOf = (kind: Kind, name: string) => `alchemy/Domain/ImplementedAt/${kind}/${name}`;

/**
 * `layer`, also carrying where it was written. Call it from `toLayer` itself,
 * so the stack still holds the caller.
 */
export const at = <A, E, R>(
  kind: Kind,
  name: string,
  layer: Layer.Layer<A, E, R>,
): Layer.Layer<A, E, R> => {
  // Folded to `true` in every bundle, which drops the rest of this file from it.
  if (globalThis.__ALCHEMY_RUNTIME__) return layer;
  const site = siteOf(new Error("toLayer").stack);
  if (site === undefined) return layer;
  // A key per implementation, beside the implementation's own: merging two
  // Layers for one policy keeps the site of the one that wins.
  // oxlint-disable-next-line effecttsgo/service-not-as-class -- one key per implementation, named at run time
  const Key = Context.Service<Site, Site>(keyOf(kind, name));
  return Layer.merge(layer, Layer.succeed(Key, site)) as Layer.Layer<A, E, R>;
};

/** Where the implementation of `name` in a built Layer was written. */
export const find = (
  implementations: Context.Context<never>,
  kind: Kind,
  name: string,
): Site | undefined =>
  (implementations as Context.Context<unknown>).mapUnsafe.get(keyOf(kind, name)) as
    | Site
    | undefined;

/** The implementations a model's Layer holds, as `Kind:name`, with where each was written. */
export type Sites = ReadonlyMap<string, Site>;

export const idOf = (kind: Kind, name: string) => `${kind}:${name}`;

/**
 * The key a story carries its Layer's sites under: a function that gives
 * them once a run of the story has built the model.
 */
export const OfStory: unique symbol = Symbol.for("alchemy/Domain/Implemented/OfStory");
