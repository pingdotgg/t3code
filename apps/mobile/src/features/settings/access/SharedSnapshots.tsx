import {
  SHARED_VISIBILITY_LABELS,
  sharedThreadErrorMessage,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  CabriCodeOrgId,
  CabriCodeSharedThreadSummary,
} from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Linking, Pressable } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { tryCopyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  revokeSharedThread,
  sharedSnapshotsAtom,
  sharedSnapshotUrl,
  sharingOrganizationsAtom,
} from "../../cloud/cabricodeSharedThreads";
import { SettingsSection } from "../components/SettingsSection";

const isActive = ({ revokedAt, expiresAt }: CabriCodeSharedThreadSummary) =>
  revokedAt === null && (expiresAt === null || Date.parse(expiresAt) > Date.now());

/** The copies of conversations each of the account's organizations shares. No machine is needed. */
export function SharedSnapshots() {
  return useAtomValue(managedRelaySessionAtom) === null ? null : <OrganizationSnapshots />;
}

function OrganizationSnapshots() {
  const gt = useGT();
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
            ? gt`Shared snapshots`
            : gt`Shared snapshots in ${{ organization: name }}`
        }
      />
    ));
  }
  return (
    <SettingsSection title={gt`Shared snapshots`}>
      {AsyncResult.isFailure(organizations) && !organizations.waiting ? (
        <LoadFailedRow onRetry={reload} />
      ) : (
        <ListRowLayout label={gt`Loading…`} disabled />
      )}
    </SettingsSection>
  );
}

function LoadFailedRow(props: { readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <ListActionRow
      icon="arrow.clockwise"
      label={gt`Try again`}
      description={gt`Could not load shared snapshots`}
      onPress={props.onRetry}
    />
  );
}

function Snapshots(props: { readonly orgId: CabriCodeOrgId; readonly title: string }) {
  const gt = useGT();
  const [pages, loadMore] = useAtom(sharedSnapshotsAtom(props.orgId));
  const reload = useAtomRefresh(sharedSnapshotsAtom(props.orgId));
  const loaded = AsyncResult.getOrElse(pages, () => null);
  const failed = AsyncResult.isFailure(pages) && !pages.waiting;
  const active = loaded?.items.filter(isActive) ?? [];
  return (
    <SettingsSection
      separated
      title={props.title}
      footer={gt`Read-only copies of conversations that members of the organization published.`}
    >
      {active.map((snapshot) => (
        <SnapshotRow key={snapshot.id} orgId={props.orgId} snapshot={snapshot} />
      ))}
      {failed ? (
        <LoadFailedRow onRetry={reload} />
      ) : loaded === null ? (
        <ListRowLayout label={gt`Loading…`} disabled />
      ) : !loaded.done ? (
        <ListActionRow
          icon="chevron.down"
          label={gt`Load more`}
          loading={pages.waiting}
          onPress={() => loadMore()}
        />
      ) : active.length === 0 ? (
        <ListRowLayout label={gt`No conversations are shared`} disabled />
      ) : null}
    </SettingsSection>
  );
}

function SnapshotRow(props: {
  readonly orgId: CabriCodeOrgId;
  readonly snapshot: CabriCodeSharedThreadSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const revoke = useAtomCommand(revokeSharedThread, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { orgId, snapshot } = props;
  const { title } = snapshot;
  const url = sharedSnapshotUrl(snapshot.id);

  const copy = async () => {
    if (!(await tryCopyTextWithHaptic(url, { target: "snapshot link" }))) {
      Dialog.alert(gt`Could not copy`, gt`Try again.`);
    }
  };
  const runRevoke = async () => {
    setBusy(true);
    const result = await revoke({ orgId, snapshotId: snapshot.id });
    setBusy(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Could not revoke the snapshot`,
        sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
      );
    }
  };
  const confirmRevoke = () =>
    void Dialog.confirm({
      title: gt`Revoke this snapshot?`,
      message: gt`Its link stops working for everyone.`,
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () => void runRevoke(),
    });

  const facts = [
    m(SHARED_VISIBILITY_LABELS[snapshot.visibility]),
    snapshot.createdByName !== null ? gt`Shared by ${{ name: snapshot.createdByName }}` : null,
    snapshot.expiresAt !== null
      ? gt`Expires ${{
          date: new Date(snapshot.expiresAt).toLocaleDateString(locale, {
            year: "numeric",
            month: "short",
            day: "numeric",
          }),
        }}`
      : gt`Does not expire`,
  ];
  const description = facts.filter((fact) => fact !== null).join(" · ");
  return (
    <Menu
      title={title}
      actions={[
        { id: "open", title: gt`Open in browser`, image: "safari" },
        ...(snapshot.visibility === "org"
          ? [{ id: "copy", title: gt`Copy link`, image: "doc.on.doc" }]
          : []),
        { id: "revoke", title: gt`Revoke`, image: "trash", attributes: { destructive: true } },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "open") void Linking.openURL(url);
        if (nativeEvent.event === "copy") void copy();
        if (nativeEvent.event === "revoke") confirmRevoke();
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${description}`}
        disabled={busy}
        className="active:opacity-60"
      >
        <ListRowLayout icon="link" label={title} description={description} disabled={busy} />
      </Pressable>
    </Menu>
  );
}
