import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

const CLI_THRESHOLD_KEY = "compaction.autoCompactionThreshold";

const decodeThresholdLimits = Schema.decodeUnknownOption(
  Schema.Struct({
    kiro: Schema.Struct({
      autoCompactionThreshold: Schema.Struct({ min: Schema.Number, max: Schema.Number }),
    }),
  }),
);

const thresholdInCliJson = (text: string): number | undefined => {
  try {
    const settings: unknown = JSON.parse(text);
    if (typeof settings !== "object" || settings === null) return undefined;
    const value = (settings as Record<string, unknown>)[CLI_THRESHOLD_KEY];
    return typeof value === "number" ? value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Kiro reads its home from `KIRO_HOME` only when that is an ordinary absolute
 * profile directory. Home directories, filesystem roots and home ancestors
 * fall back to `~/.kiro`, as Kiro does.
 */
export const resolveKiroHome = Effect.fn("resolveKiroHome")(function* (input: {
  readonly configuredKiroHome: string | undefined;
  readonly homeDirectory: string;
}) {
  const path = yield* Path.Path;
  const homeDirectory = path.resolve(input.homeDirectory);
  const configured = input.configuredKiroHome?.trim();
  if (configured === undefined || configured.length === 0 || !path.isAbsolute(configured)) {
    return path.join(homeDirectory, ".kiro");
  }
  const absolute = path.resolve(configured);
  if (absolute === path.parse(absolute).root) return path.join(homeDirectory, ".kiro");
  const relativeToHome = path.relative(absolute, homeDirectory);
  const homeOrAncestor =
    relativeToHome === "" ||
    (!relativeToHome.startsWith(`..${path.sep}`) &&
      relativeToHome !== ".." &&
      !path.isAbsolute(relativeToHome));
  return homeOrAncestor ? path.join(homeDirectory, ".kiro") : absolute;
});

/**
 * Kiro's agent applies only the threshold its client sends at session setup;
 * `cli.json` is read by Kiro's own TUI, which forwards it. T3 reads it the same
 * way: the workspace's `.kiro/settings/cli.json` over the Kiro home's.
 */
export const readKiroAutoCompactionThreshold = Effect.fn("readKiroAutoCompactionThreshold")(
  function* (input: { readonly cwd: string; readonly kiroHome: string }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const read = (file: string) =>
      fileSystem.readFileString(file).pipe(
        Effect.map(thresholdInCliJson),
        Effect.orElseSucceed(() => undefined),
      );
    const workspace = yield* read(path.join(input.cwd, ".kiro", "settings", "cli.json"));
    return workspace ?? (yield* read(path.join(input.kiroHome, "settings", "cli.json")));
  },
);

/**
 * Session `_meta` carrying the threshold. Kiro fails session setup on a value
 * outside the range its `initialize` result advertises, and older Kiro
 * advertises none, so like Kiro's TUI the threshold is sent only when in range.
 */
export function kiroCompactionSessionMeta(
  threshold: number,
  initializeResult: EffectAcpSchema.InitializeResponse,
): EffectAcpSchema.NewSessionRequest["_meta"] | undefined {
  const limits = Option.getOrUndefined(
    decodeThresholdLimits(initializeResult.agentCapabilities?._meta),
  )?.kiro.autoCompactionThreshold;
  if (
    limits === undefined ||
    !Number.isFinite(threshold) ||
    threshold < limits.min ||
    threshold > limits.max
  ) {
    return undefined;
  }
  return {
    kiro: { settings: { compaction: { enabled: true, autoCompactionThreshold: threshold } } },
  };
}
