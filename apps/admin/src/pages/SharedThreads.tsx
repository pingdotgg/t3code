import type { CabriCodeSharedThreadSummary } from "@t3tools/contracts/cabricodeCloud";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { ConfirmButton } from "../components/ConfirmButton";
import { LoadMore } from "../components/LoadMore";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { Timestamp } from "../components/Timestamp";
import { Badge } from "../components/ui/badge";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { useOrgFilter } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { orgsQuery, sharedThreadsQuery } from "../lib/queries";

const COLUMNS = [
  "Conversation",
  "Organization",
  "Visible to",
  "Shared by",
  "Shared",
  "Expires",
  "",
];

export const revokeSharedThread = (snapshotId: string) =>
  callAdmin((client) => client.sharedThreadSnapshots.revoke({ params: { snapshotId } }));

function Row({
  snapshot,
  orgName,
}: {
  readonly snapshot: CabriCodeSharedThreadSummary;
  readonly orgName: string | undefined;
}) {
  return (
    <tr>
      <Cell>
        <div className="max-w-72 truncate font-medium">{snapshot.title}</div>
        <div className="max-w-72 truncate text-xs text-muted-foreground">
          {snapshot.projectTitle}
        </div>
      </Cell>
      <Cell>{orgName ?? snapshot.orgId}</Cell>
      <Cell>
        {snapshot.visibility === "link" ? (
          <Badge tone="warning">Anyone with the link</Badge>
        ) : (
          <Badge>Organization members</Badge>
        )}
      </Cell>
      <Cell>{snapshot.createdByName ?? "Deleted account"}</Cell>
      <Cell>
        <Timestamp value={snapshot.createdAt} />
      </Cell>
      <Cell>
        {snapshot.expiresAt === null ? "Never" : <Timestamp value={snapshot.expiresAt} />}
      </Cell>
      <Cell className="text-right">
        {snapshot.revokedAt === null ? (
          <ConfirmButton
            label="Revoke"
            accessibleLabel={`Revoke ${snapshot.title}`}
            variant="danger"
            title={`Revoke ${snapshot.title}?`}
            description="Its link stops working and the shared copy is deleted from the cloud. The original thread stays on its machine. This cannot be undone."
            successMessage="Shared thread revoked"
            onConfirm={() => revokeSharedThread(snapshot.id)}
          />
        ) : (
          <Badge tone="danger">Revoked</Badge>
        )}
      </Cell>
    </tr>
  );
}

export function SharedThreadsPage() {
  const [orgId] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  const snapshots = useInfiniteQuery(sharedThreadsQuery(orgId));
  return (
    <Page
      title="Shared threads"
      description="Copies of conversations people chose to publish. Their content is not shown here."
    >
      <QueryState query={snapshots}>
        {({ pages }) => {
          const rows = pages.flatMap((page) => page.items);
          return (
            <Table label="Shared threads" columns={COLUMNS}>
              {rows.length === 0 && (
                <EmptyRow columns={COLUMNS.length}>Nobody has shared a conversation.</EmptyRow>
              )}
              {rows.map((snapshot) => (
                <Row
                  key={snapshot.id}
                  snapshot={snapshot}
                  orgName={orgs.data?.find((org) => org.id === snapshot.orgId)?.name}
                />
              ))}
            </Table>
          );
        }}
      </QueryState>
      <LoadMore query={snapshots} />
    </Page>
  );
}
