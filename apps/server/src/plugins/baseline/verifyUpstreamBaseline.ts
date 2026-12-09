import type { UpstreamBaseline } from "@t3tools/contracts";

export type VerifyUpstreamBaselineResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly unregistered: ReadonlyArray<string>;
      readonly missingExitCondition: ReadonlyArray<string>;
    };

export function verifyUpstreamBaseline(
  baseline: UpstreamBaseline,
  modifiedUpstreamPaths: ReadonlyArray<string>,
): VerifyUpstreamBaselineResult {
  const registered = new Set(baseline.patches.map((patch) => patch.upstreamPath));
  const withoutExitCondition = new Set(
    baseline.patches
      .filter((patch) => !patch.exitCondition?.trim())
      .map((patch) => patch.upstreamPath),
  );
  const paths = [...new Set(modifiedUpstreamPaths)];
  const unregistered = paths.filter((path) => !registered.has(path));
  const missingExitCondition = paths.filter((path) => withoutExitCondition.has(path));

  return unregistered.length === 0 && missingExitCondition.length === 0
    ? { ok: true }
    : { ok: false, unregistered, missingExitCondition };
}
