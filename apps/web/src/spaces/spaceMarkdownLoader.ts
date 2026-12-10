import type { SpaceBlock } from "@t2code/contracts/spaces";

const load = () => import("@t2code/client-runtime/spaces-markdown");

type SpaceMarkdown = Awaited<ReturnType<typeof load>>;

let loaded: SpaceMarkdown | null = null;
let loading: Promise<SpaceMarkdown | null> | null = null;

/** The Markdown converter loads on demand: the public page viewer shares the editor but never needs it. */
export function loadSpaceMarkdown(): Promise<SpaceMarkdown | null> {
  loading ??= load().then(
    (module) => (loaded = module),
    () => ((loading = null), null),
  );
  return loading;
}

export const loadedSpaceMarkdown = () => loaded;

export function copyBlocksAsMarkdown(blocks: readonly SpaceBlock[]): void {
  void import("./agent/pageMarkdown").then((module) => module.copySpaceBlocksMarkdown(blocks));
}
