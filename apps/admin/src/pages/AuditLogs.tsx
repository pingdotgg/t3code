import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { AuditTable } from "../components/AuditTable";
import { OrgSelect } from "../components/OrgSelect";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { LoadMore } from "../components/LoadMore";
import { Button } from "../components/ui/button";
import { Field, Input } from "../components/ui/field";
import { useOrgFilter } from "../lib/admin";
import { auditLogsQuery } from "../lib/queries";

const route = getRouteApi("/audit-logs");

/** A cleared field is no filter: the API refuses an empty one. */
const filled = (value: FormDataEntryValue | null) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export function AuditLogsPage() {
  const { action, targetType, actorUserId } = route.useSearch();
  const navigate = route.useNavigate();
  const [orgId] = useOrgFilter();
  const query = useInfiniteQuery(auditLogsQuery({ orgId, action, targetType, actorUserId }));
  const logs = query.data?.pages.flatMap((page) => page.items) ?? [];
  const seen = (values: ReadonlyArray<string | null>) =>
    [...new Set(values)].filter((value) => value !== null).sort();
  return (
    <Page title="Audit logs" description="Who did what, newest first.">
      <form
        // The fields start from the URL, so Reset and the back button have to start them again.
        key={JSON.stringify([action, targetType, actorUserId])}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          void navigate({
            search: {
              action: filled(fields.get("action")),
              targetType: filled(fields.get("targetType")),
              actorUserId: filled(fields.get("actorUserId")),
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
