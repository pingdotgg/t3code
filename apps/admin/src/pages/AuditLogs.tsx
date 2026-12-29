import {
  CABRICODE_AUDIT_EXPORT_MAX_ROWS,
  CABRICODE_AUDIT_EXPORT_TRUNCATED_HEADER,
  type CabriCodeAuditLogExportQuery,
} from "@t3tools/contracts/cabricodeAdmin";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { DownloadIcon } from "lucide-react";

import { AuditTable } from "../components/AuditTable";
import { OrgSelect } from "../components/OrgSelect";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { LoadMore } from "../components/LoadMore";
import { Button } from "../components/ui/button";
import { Field, Input } from "../components/ui/field";
import { toast } from "../components/ui/toast";
import { useOrgFilter } from "../lib/admin";
import { callAdmin, errorMessage } from "../lib/adminApi";
import { rawText } from "../lib/formFields";
import { fromLocalInput, toLocalInput } from "../lib/localDateTime";
import { auditLogsQuery } from "../lib/queries";

const route = getRouteApi("/audit-logs");
/** Without it the year takes six digits, which is no date to the API. */
const LAST_MINUTE = "9999-12-31T23:59";

/** A cleared field is no filter: the API refuses an empty one. */
const filled = (value: FormDataEntryValue | null) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** The file as the server wrote it, and whether more entries matched than it holds. */
export const exportAuditLogs = (query: CabriCodeAuditLogExportQuery) =>
  callAdmin((client) =>
    client.auditLogs.export({ query, responseMode: "decoded-and-response" }).pipe(
      Effect.flatMap(([, response]) =>
        Effect.map(response.text, (content) => ({
          content,
          truncated: response.headers[CABRICODE_AUDIT_EXPORT_TRUNCATED_HEADER] === "true",
        })),
      ),
    ),
  );

/** A link cannot carry the session token, so the page fetches the file and hands it over. */
const saveFile = (fileName: string, content: string, type: string) => {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
};

function ExportButton({ query }: { readonly query: CabriCodeAuditLogExportQuery }) {
  const label = `Export ${query.format.toUpperCase()}`;
  const download = useMutation({
    mutationFn: () => exportAuditLogs(query),
    onSuccess: ({ content, truncated }) => {
      saveFile(
        `cabricode-audit-logs.${query.format}`,
        content,
        query.format === "csv" ? "text/csv" : "application/json",
      );
      if (truncated) {
        toast.info(
          `Only the newest ${CABRICODE_AUDIT_EXPORT_MAX_ROWS.toLocaleString("en")} events were exported. Pick a shorter period for the rest.`,
        );
      } else toast.success("Audit logs exported");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  return (
    <Button disabled={download.isPending} onClick={() => download.mutate()}>
      <DownloadIcon aria-hidden />
      {label}
    </Button>
  );
}

export function AuditLogsPage() {
  const { action, targetType, actorUserId, since, until } = route.useSearch();
  const navigate = route.useNavigate();
  const [orgId] = useOrgFilter();
  const filters = { orgId, action, targetType, actorUserId, since, until };
  const query = useInfiniteQuery(auditLogsQuery(filters));
  const logs = query.data?.pages.flatMap((page) => page.items) ?? [];
  const seen = (values: ReadonlyArray<string | null>) =>
    [...new Set(values)].filter((value) => value !== null).sort();
  return (
    <Page
      title="Audit logs"
      description="Who did what, newest first."
      actions={
        <div className="flex gap-2">
          <ExportButton query={{ ...filters, format: "csv" }} />
          <ExportButton query={{ ...filters, format: "json" }} />
        </div>
      }
    >
      <form
        // The fields start from the URL, so Reset and the back button have to start them again.
        key={JSON.stringify([action, targetType, actorUserId, since, until])}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          void navigate({
            search: {
              action: filled(fields.get("action")),
              targetType: filled(fields.get("targetType")),
              actorUserId: filled(fields.get("actorUserId")),
              since: fromLocalInput(rawText(fields, "since")),
              until: fromLocalInput(rawText(fields, "until")),
            },
          });
        }}
      >
        <OrgSelect />
        <Field label="Action" className="w-48">
          <Input name="action" list="audit-actions" defaultValue={action} placeholder="Any" />
        </Field>
        <Field label="Target type" className="w-40">
          <Input
            name="targetType"
            list="audit-targets"
            defaultValue={targetType}
            placeholder="Any"
          />
        </Field>
        <Field label="Actor user ID" className="w-56">
          <Input name="actorUserId" defaultValue={actorUserId} placeholder="Anyone" />
        </Field>
        <div className="flex flex-wrap gap-3">
          <Field label="Since" className="w-52">
            <Input
              name="since"
              type="datetime-local"
              max={LAST_MINUTE}
              defaultValue={toLocalInput(since)}
            />
          </Field>
          <Field label="Until" className="w-52">
            <Input
              name="until"
              type="datetime-local"
              max={LAST_MINUTE}
              defaultValue={toLocalInput(until)}
            />
          </Field>
        </div>
        <datalist id="audit-actions">
          {seen(logs.map((log) => log.action)).map((value) => (
            <option key={value} value={value} />
          ))}
        </datalist>
        <datalist id="audit-targets">
          {seen(logs.map((log) => log.targetType)).map((value) => (
            <option key={value} value={value} />
          ))}
        </datalist>
        <Button type="submit" variant="primary">
          Apply
        </Button>
        <Button onClick={() => void navigate({ search: { org: undefined } })}>Reset</Button>
      </form>
      <QueryState query={query}>{() => <AuditTable logs={logs} />}</QueryState>
      <LoadMore query={query} />
    </Page>
  );
}
