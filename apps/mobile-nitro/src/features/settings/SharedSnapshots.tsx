import {
  SHARED_VISIBILITY_LABELS,
  sharedThreadErrorMessage,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  CabriCodeOrgId,
  CabriCodeSharedThreadSummary,
} from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import {
  revokeSharedThread,
  sharedSnapshotsAtom,
  sharedSnapshotUrl,
  sharingOrganizationsAtom,
} from "../../cloud/cabricodeSharedThreads.ts";
import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, copyText, showAlert } from "../../ui/uikit.ts";
import { ActionRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";

const isActive = ({ revokedAt, expiresAt }: CabriCodeSharedThreadSummary) =>
  revokedAt === null && (expiresAt === null || Date.parse(expiresAt) > Date.now());

/** The copies of conversations each of the account's organizations shares. No machine is needed. */
export function SharedSnapshots() {
  return useAtomValue(managedRelaySessionAtom) === null ? null : <OrganizationSnapshots />;
}

function OrganizationSnapshots() {
  const m = useMessages();
  const organizations = useAtomValue(sharingOrganizationsAtom);
  const reload = useAtomRefresh(sharingOrganizationsAtom);
  if (AsyncResult.isSuccess(organizations)) {
    const { value: orgs } = organizations;
    return orgs.map(({ id, name }) => (
      <Snapshots
        key={id}
        orgId={id}
        title={
          orgs.length === 1
            ? m(msg("Shared snapshots"))
            : m(msg`Shared snapshots in ${{ organization: name }}`)
        }
      />
    ));
  }
  return (
    <GroupedSection title={m(msg("Shared snapshots"))}>
      {AsyncResult.isFailure(organizations) && !organizations.waiting ? (
        <LoadFailedRow onRetry={reload} />
      ) : (
        <MatrixListRow dimmed title={m(msg("Loading…"))} />
      )}
    </GroupedSection>
  );
}

function LoadFailedRow(props: { readonly onRetry: () => void }) {
  const m = useMessages();
  return (
    <ActionRow
      icon="arrow.clockwise"
      title={m(msg("Try again"))}
      problem={m(msg("Could not load shared snapshots"))}
      onPress={props.onRetry}
    />
  );
}

function Snapshots(props: { readonly orgId: CabriCodeOrgId; readonly title: string }) {
  const m = useMessages();
  const [pages, loadMore] = useAtom(sharedSnapshotsAtom(props.orgId));
  const reload = useAtomRefresh(sharedSnapshotsAtom(props.orgId));
  const loaded = AsyncResult.getOrElse(pages, () => null);
  const failed = AsyncResult.isFailure(pages) && !pages.waiting;
  const active = loaded?.items.filter(isActive) ?? [];
  return (
    <GroupedSection
      separated
      title={props.title}
      footer={m(
        msg("Read-only copies of conversations that members of the organization published."),
      )}
    >
      {active.map((snapshot) => (
        <SnapshotRow key={snapshot.id} orgId={props.orgId} snapshot={snapshot} />
      ))}
      {failed ? (
        <LoadFailedRow key="failed" onRetry={reload} />
      ) : loaded === null ? (
        <MatrixListRow key="loading" dimmed title={m(msg("Loading…"))} />
      ) : !loaded.done ? (
        <ActionRow
          key="more"
          icon="chevron.down"
          title={m(msg("Load more"))}
          busyTitle={m(msg("Loading…"))}
          busy={pages.waiting}
          onPress={() => loadMore()}
        />
      ) : active.length === 0 ? (
        <MatrixListRow key="empty" dimmed title={m(msg("No conversations are shared"))} />
      ) : null}
    </GroupedSection>
  );
}

function SnapshotRow(props: {
  readonly orgId: CabriCodeOrgId;
  readonly snapshot: CabriCodeSharedThreadSummary;
}) {
  const m = useMessages();
  const theme = useTheme();
  const locale = useFormattingLocale();
  const [busy, setBusy] = useState(false);
  const { orgId, snapshot } = props;
  const url = sharedSnapshotUrl(snapshot.id);

  const revoke = async () => {
    const confirmed = await confirmAlert({
      title: mNow(msg("Revoke this snapshot?")),
      message: mNow(msg("Its link stops working for everyone.")),
      confirmTitle: mNow(msg("Revoke")),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      revokeSharedThread,
      { orgId, snapshotId: snapshot.id },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag !== "Success") {
      void showAlert(
        mNow(msg("Could not revoke the snapshot")),
        sharedThreadErrorMessage(squashAtomCommandFailure(result), mNow),
      );
    }
  };

  const facts = [
    m(SHARED_VISIBILITY_LABELS[snapshot.visibility]),
    snapshot.createdByName !== null ? m(msg`Shared by ${{ name: snapshot.createdByName }}`) : null,
    snapshot.expiresAt !== null
      ? m(
          msg`Expires ${{
            date: new Date(snapshot.expiresAt).toLocaleDateString(locale, {
              year: "numeric",
              month: "short",
              day: "numeric",
            }),
          }}`,
        )
      : m(msg("Does not expire")),
  ];
  const item = (id: string, title: string, systemImage: string) => ({
    id,
    title,
    systemImage,
    group: "",
    on: false,
  });
  return (
    <MatrixListRow
      leading={<Icon name="link" size={22} color={theme.iconMuted} />}
      title={snapshot.title}
      note={{ tone: "muted", text: facts.filter((fact) => fact !== null).join(" · ") }}
      disabled={busy}
      menu={{
        items: [
          item("open", m(msg("Open in browser")), "safari"),
          ...(snapshot.visibility === "org"
            ? [item("copy", m(msg("Copy link")), "doc.on.doc")]
            : []),
          item("revoke", m(msg("Revoke")), "trash"),
        ],
        onSelect: (id) => {
          if (id === "open") openUrl(url);
          if (id === "copy") copyText(url);
          if (id === "revoke") void revoke();
        },
      }}
    />
  );
}
