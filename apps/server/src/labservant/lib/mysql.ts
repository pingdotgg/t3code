import { LabServantRefusal } from "@t3tools/contracts";

export type MysqlRow = ReadonlyArray<string | null>;

/** Quotes an identifier LabServant created or read from the server. */
export function identifier(name: string): string {
  if (!/^[A-Za-z0-9_$]+$/.test(name) || name.length > 64)
    throw new LabServantRefusal({ reason: "invalid-input" });
  return "`" + name + "`";
}

export function literal(value: string): string {
  return "'" + value.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

/** Reverses the escaping of `mysql --batch` output. */
export function unescapeField(value: string): string | null {
  if (value === "NULL") return null;
  return value.replace(/\\(.)/g, (_, c: string) =>
    c === "n" ? "\n" : c === "t" ? "\t" : c === "0" ? "\0" : c === "r" ? "\r" : c,
  );
}

/** Rows of `mysql --batch --skip-column-names` output. */
export function parseRows(output: string): ReadonlyArray<MysqlRow> {
  return output
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split("\t").map(unescapeField));
}

/** Counts views, triggers, routines and events, which can't be copied table by table. */
export function schemaObjectsQuery(schema: string): string {
  const s = literal(schema);
  return `SELECT (SELECT COUNT(*) FROM information_schema.views WHERE table_schema=${s}) + (SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema=${s}) + (SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema=${s}) + (SELECT COUNT(*) FROM information_schema.events WHERE event_schema=${s})`;
}

export function tableCountQuery(schema: string): string {
  return `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=${literal(schema)}`;
}

export function tableNamesQuery(schema: string): string {
  return `SELECT table_name FROM information_schema.tables WHERE table_schema=${literal(schema)}`;
}

/** Bytes per schema and the part of each that is in `telemetryTables`. */
export function sizesQuery(telemetryTables: ReadonlyArray<string>): string {
  const list = telemetryTables.map(literal).join(",");
  return `SELECT table_schema, COALESCE(SUM(data_length+index_length),0), COALESCE(SUM(CASE WHEN table_name IN (${list}) THEN data_length+index_length ELSE 0 END),0) FROM information_schema.tables GROUP BY table_schema`;
}
