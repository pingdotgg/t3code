import {
  formatModelDimensions,
  formatModelTriangles,
} from "@t3tools/client-runtime/model-preview/format";
import type { ModelSummary } from "@t3tools/client-runtime/model-preview/load";
import { part, plural, type useGT } from "gt-react";

/** `6 meshes · 12.8k tris · 124 × 80 × 92 mm`, for the file subheader or the phone stats bar. */
export const modelStatsLabel = (
  summary: ModelSummary,
  gt: ReturnType<typeof useGT>,
  locale: string | undefined,
) =>
  gt`${plural(
    { count: summary.meshes },
    {
      one: part`${{ count: summary.meshes }} mesh`,
      other: part`${{ count: summary.meshes }} meshes`,
    },
  )} · ${{ triangles: formatModelTriangles(summary.triangles, locale) }} tris · ${{
    dimensions: formatModelDimensions(summary, locale),
  }}`;
