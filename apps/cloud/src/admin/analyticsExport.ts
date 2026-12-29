import type {
  CabriCodeAnalyticsExportQuery,
  CabriCodeAnalyticsSummary,
} from "@t3tools/contracts/cabricodeAdmin";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { toCsv } from "./auditExport.ts";

const COLUMNS = [
  /** What the line is about: the `total`, a `day`, a `model` or a `member`. */
  "record",
  "date",
  "provider",
  "model",
  "userId",
  "email",
  "name",
  "status",
  "activeUsers",
  "turnCount",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
  "estimatedCostUsd",
  "lastActiveDate",
] as const;
type Line = { readonly [Column in (typeof COLUMNS)[number]]?: string | null };

/** Every micro-dollar, without the errors of a division. */
export const usdOf = (micros: number) =>
  `${Math.floor(micros / 1_000_000)}.${String(micros % 1_000_000).padStart(6, "0")}`;

const line = (
  record: "total" | "day" | "model" | "member",
  row: { readonly [name: string]: string | number | boolean | null },
  micros: number,
): Line => ({
  ...Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, value === null ? null : String(value)]),
  ),
  record,
  estimatedCostUsd: usdOf(micros),
});

/** The whole summary as one table, told apart by its first column. */
export const analyticsCsv = (summary: CabriCodeAnalyticsSummary): string => {
  const { totals, daily, byProviderModel, members } = summary;
  return toCsv(COLUMNS, [
    line("total", { ...totals, turnCount: totals.totalTurns }, totals.estimatedCostUsdMicros),
    ...daily.map((row) => line("day", row, row.estimatedCostUsdMicros)),
    ...byProviderModel.map((row) => line("model", row, row.estimatedCostUsdMicros)),
    ...members.map((row) =>
      line(
        "member",
        { ...row, status: row.active ? "active" : "dormant" },
        row.estimatedCostUsdMicros,
      ),
    ),
  ]);
};

export const analyticsDownload =
  (format: CabriCodeAnalyticsExportQuery["format"]) => (summary: CabriCodeAnalyticsSummary) =>
    HttpServerResponse.text(format === "csv" ? analyticsCsv(summary) : JSON.stringify(summary), {
      contentType: format === "csv" ? "text/csv; charset=utf-8" : "application/json",
      headers: {
        "cache-control": "no-store",
        "content-disposition": `attachment; filename="cabricode-usage-${summary.days}d.${format}"`,
      },
    });
