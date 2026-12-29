import {
  CABRICODE_AUDIT_EXPORT_TRUNCATED_HEADER,
  type CabriCodeAuditLog,
  type CabriCodeAuditLogExportQuery,
} from "@t3tools/contracts/cabricodeAdmin";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const COLUMNS = [
  "id",
  "createdAt",
  "action",
  "orgId",
  "actorUserId",
  "actorEmail",
  "targetType",
  "targetId",
  "ipAddress",
  "userAgent",
  "metadata",
] as const satisfies ReadonlyArray<keyof CabriCodeAuditLog>;

/**
 * Where a spreadsheet may see a formula: at the start of the cell, past any blanks, and at the start
 * of a line in it, which some take for a cell of its own. The last four are the full-width forms.
 */
const FORMULA_START =
  /^(?=[\t\r]|\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])|(?<=[\r\n])(?=[^\S\r\n]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/g;

/** A spreadsheet runs what looks like a formula, and strangers choose some of these texts. */
const cell = (value: string | null) => {
  const inert = (value ?? "").replace(FORMULA_START, "'");
  return /[",\r\n]/.test(inert) ? `"${inert.replaceAll('"', '""')}"` : inert;
};

/** RFC 4180, with a header line. A column that a row lacks stays empty. */
export const toCsv = <Column extends string>(
  columns: ReadonlyArray<Column>,
  rows: ReadonlyArray<{ readonly [Name in Column]?: string | null }>,
): string =>
  [
    columns.join(","),
    ...rows.map((row) => columns.map((column) => cell(row[column] ?? null)).join(",")),
    "",
  ].join("\r\n");

export const auditLogsCsv = (items: ReadonlyArray<CabriCodeAuditLog>): string =>
  toCsv(
    COLUMNS,
    items.map((item) => ({ ...item, metadata: JSON.stringify(item.metadata) })),
  );

export const auditLogsDownload =
  (format: CabriCodeAuditLogExportQuery["format"]) =>
  (exported: { readonly items: ReadonlyArray<CabriCodeAuditLog>; readonly truncated: boolean }) =>
    HttpServerResponse.text(
      format === "csv" ? auditLogsCsv(exported.items) : JSON.stringify(exported.items),
      {
        contentType: format === "csv" ? "text/csv; charset=utf-8" : "application/json",
        headers: {
          "cache-control": "no-store",
          "content-disposition": `attachment; filename="cabricode-audit-logs.${format}"`,
          [CABRICODE_AUDIT_EXPORT_TRUNCATED_HEADER]: String(exported.truncated),
        },
      },
    );
