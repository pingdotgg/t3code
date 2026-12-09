#!/usr/bin/env node

import { runUpstreamBaselineCheck } from "../../../../../scripts/refresh/check-upstream-baseline.ts";
import { verifyUpstreamBaseline } from "./verifyUpstreamBaseline.ts";

if (import.meta.main) {
  runUpstreamBaselineCheck(verifyUpstreamBaseline);
}
