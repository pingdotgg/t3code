import type { GatewayToolView as GatewayToolViewModel } from "@t3tools/shared/commandViews/types";
import { useGT } from "gt-react";

import { Badge } from "../../ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../ui/table";

// oxlint-disable-next-line t3code/no-em-dash-copy -- A null cell reads as a dash, not as a word.
const EM_DASH = "—";

function cellText(value: unknown): string {
  if (value === null || value === undefined) return EM_DASH;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

export function GatewayToolView({ view }: { readonly view: GatewayToolViewModel }) {
  const gt = useGT();
  const { table } = view;
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        {view.toolName ? <span className="font-mono text-foreground">{view.toolName}</span> : null}
        {view.service ? <Badge variant="outline">{view.service}</Badge> : null}
        <span>
          {gt("{count, plural, one {# result} other {# results}}", { count: table?.total ?? 0 })}
        </span>
      </div>
      {view.scalars.length > 0 ? (
        <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3">
          {view.scalars.map((scalar) => (
            <div key={scalar.key} className="contents">
              <dt className="flex min-h-6 items-center truncate font-mono text-muted-foreground">
                {scalar.key}
              </dt>
              <dd className="flex min-h-6 min-w-0 items-center truncate font-mono text-foreground/85">
                {cellText(scalar.value)}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {table ? (
        <div>
          <div className="pt-1.5 pb-0.5 font-medium text-muted-foreground">
            {table.total > table.rows.length
              ? gt("{key}: showing {shown} of {total}", {
                  key: table.key,
                  shown: table.rows.length,
                  total: table.total,
                })
              : table.key}
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                {table.columns.map((column) => (
                  <TableHead key={column}>{column}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {table.rows.map((row, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- rows have no identity and never reorder
                <TableRow key={index}>
                  {table.columns.map((column) => {
                    const text = cellText(row[column]);
                    return (
                      <TableCell key={column}>
                        <span className="block max-w-64 truncate font-mono text-foreground/85">
                          {text}
                        </span>
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </div>
  );
}
