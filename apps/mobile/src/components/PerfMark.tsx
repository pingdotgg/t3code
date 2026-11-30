import { useLayoutEffect } from "react";

import type { PerfProbe } from "../features/development/perf-probe-hooks";

/**
 * Tells mobile:metrics' probe the commit that first mounted this element. Render it only while
 * `perfProbe` is set, where the phase it names begins: `{perfProbe ? <PerfMark … /> : null}`.
 */
export function PerfMark(props: { readonly probe: PerfProbe; readonly name: string }) {
  const { probe, name } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the commit to the dev-only perf probe
  useLayoutEffect(() => probe.mark(name), [probe, name]);
  return null;
}
