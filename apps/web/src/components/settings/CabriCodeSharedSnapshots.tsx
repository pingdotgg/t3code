import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  CabriCodeOrgId,
  CabriCodeSharedThreadSummary,
} from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  revokeSharedThread,
  sharedSnapshotsAtom,
  sharingOrganizationsAtom,
} from "~/cloud/cabricodeSharedThreads";
import { requestConfirmDialog } from "~/confirmDialog";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export const SHARED_SNAPSHOTS_SECTION_ID = "shared-snapshots";

/** The page of a snapshot. A link's secret is never kept, so for one this opens the member's view. */
const snapshotUrl = (id: string) =>
  new URL(
    `/shared/${encodeURIComponent(id)}`,
    configuredHostedAppUrl() ?? window.location.origin,
  ).toString();

const isActive = ({ revokedAt, expiresAt }: CabriCodeSharedThreadSummary) =>
  revokedAt === null && (expiresAt === null || Date.parse(expiresAt) > Date.now());

export function CabriCodeSharedSnapshots() {
  return useAtomValue(managedRelaySessionAtom) === null ? null : <SharedSnapshotsSection />;
}

function SharedSnapshotsSection() {
  const gt = useGT();
  const organizations = useAtomValue(sharingOrganizationsAtom);
  const reload = useAtomRefresh(sharingOrganizationsAtom);
  const [pickedOrgId, setPickedOrgId] = useState<string | null>(null);
  const loaded = AsyncResult.isSuccess(organizations) ? organizations.value : null;
  if (loaded?.orgs.length === 0) return null;
  const org =
    loaded?.orgs.find(({ id }) => id === (pickedOrgId ?? loaded.defaultOrgId)) ?? loaded?.orgs[0];
  return (
    <SettingsSection
      id={SHARED_SNAPSHOTS_SECTION_ID}
      title={gt`Shared snapshots`}
      description={gt`Read-only copies of conversations that members of the organization published.`}
      headerAction={
        org !== undefined && loaded !== null && loaded.orgs.length > 1 ? (
          <Select value={org.id as string} onValueChange={setPickedOrgId}>
            <SelectTrigger aria-label={gt`Organization`}>
              <SelectValue>{org.name}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {loaded.orgs.map(({ id, name }) => (
                <SelectItem key={id} value={id as string}>
                  {name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null
      }
    >
      {org !== undefined ? (
        <SnapshotRows key={org.id} orgId={org.id} />
      ) : AsyncResult.isFailure(organizations) ? (
        <LoadFailedRow onRetry={reload} />
      ) : (
        <SettingsRow title={gt`Loading…`} />
      )}
    </SettingsSection>
  );
}

function LoadFailedRow({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`Could not load shared snapshots`}
      description={gt`Could not reach the server. Check your connection, then try again.`}
      control={
        <Button size="xs" variant="outline" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      }
    />
  );
}

function SnapshotRows({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const gt = useGT();
  const [pages, loadMore] = useAtom(sharedSnapshotsAtom(orgId));
  const reload = useAtomRefresh(sharedSnapshotsAtom(orgId));
  const loaded = AsyncResult.getOrElse(pages, () => null);
  if (loaded === null) {
    return AsyncResult.isFailure(pages) && !pages.waiting ? (
      <LoadFailedRow onRetry={reload} />
    ) : (
      <SettingsRow title={gt`Loading…`} />
    );
  }
  const active = loaded.items.filter(isActive);
  return (
    <>
      {active.map((snapshot) => (
        <SnapshotRow key={snapshot.id} orgId={orgId} snapshot={snapshot} />
      ))}
      {active.length === 0 && loaded.done ? (
        <SettingsRow title={gt`No conversations are shared`} />
      ) : null}
      {AsyncResult.isFailure(pages) && !pages.waiting ? (
        <LoadFailedRow onRetry={reload} />
      ) : loaded.done ? null : (
        <SettingsRow
          title={gt`Older snapshots`}
          control={
            <Button size="xs" variant="outline" disabled={pages.waiting} onClick={() => loadMore()}>
              {pages.waiting ? gt`Loading…` : gt`Load more`}
            </Button>
          }
        />
      )}
    </>
  );
}

function SnapshotRow({
  orgId,
  snapshot,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly snapshot: CabriCodeSharedThreadSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const revoke = useAtomCommand(revokeSharedThread, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: string | null }>({
    busy: false,
    error: null,
  });
  const { title } = snapshot;
  const url = snapshotUrl(snapshot.id);

  const confirmRevoke = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Revoke “${{ title }}”? Its link stops working for everyone.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setState({ busy: true, error: null });
    const result = await revoke({ orgId, snapshotId: snapshot.id });
    setState({
      busy: false,
      error:
        result._tag === "Success"
          ? null
          : sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
    });
  };

  const facts = [
    snapshot.visibility === "org" ? m(msg("Organization members")) : m(msg("Anyone with the link")),
    snapshot.createdByName !== null ? gt`Shared by ${{ name: snapshot.createdByName }}` : null,
    snapshot.expiresAt !== null
      ? gt`Expires ${{ date: formatDateTimeTimestamp(snapshot.expiresAt, timestampFormat) }}`
      : gt`Does not expire`,
  ];
  return (
    <SettingsRow
      title={title}
      description={facts.filter((fact) => fact !== null).join(" · ")}
      status={
        state.error !== null ? (
          <span role="alert" className="text-destructive">
            {state.error}
          </span>
        ) : null
      }
      control={
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Open ${{ title }}`}
            render={<a href={url} target="_blank" rel="noopener noreferrer" />}
          >
            <T context="verb, open the link">Open</T>
          </Button>
          {snapshot.visibility === "org" ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Copy the link to ${{ title }}`}
              onClick={() => copyToClipboard(url)}
            >
              {isCopied ? gt`Copied` : gt`Copy link`}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="destructive-outline"
            aria-label={gt`Revoke ${{ title }}`}
            disabled={state.busy}
            onClick={() => void confirmRevoke()}
          >
            <T>Revoke</T>
          </Button>
        </div>
      }
    />
  );
}
