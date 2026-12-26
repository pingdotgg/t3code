import {
  isCompanyMemberAccessError,
  memberAccess,
} from "@t3tools/client-runtime/state/companyMembers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { AuthAccessWriteScope, COMPANY_ADMIN_SCOPES } from "@t3tools/contracts/auth";
import {
  type CompanyBrainCollection,
  CompanyBrainCollectionId,
} from "@t3tools/contracts/companyBrain";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, EllipsisIcon, UserPlusIcon, UsersIcon } from "lucide-react";
import { useState } from "react";

import { m } from "~/t4/messages";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { authAccessListAtom } from "~/state/auth";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { companyBrainEnvironment } from "~/state/companyBrain";
import { companyMembers } from "~/state/companyMembers";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { brainFailure } from "./companyBrain.logic";
import { accessSnapshotOf, removalPlan } from "./companyMachines.logic";
import {
  type Member,
  memberFields,
  memberFromRecord,
  memberInviteUrl,
  type MemberRole,
  MEMBERS_COLLECTION,
  MEMBERS_COLLECTION_LABEL,
  MEMBERS_DESCRIPTION,
} from "./companyPeople.logic";
import { useCompanyMachines } from "./useCompanyRecords";
import { TeamJoinLinksCard } from "../team/TeamJoinLinksCard";

/** Our own failures explain themselves; anything else is a transport problem. */
const failureMessage = (error: unknown) =>
  isCompanyMemberAccessError(error)
    ? error.message
    : `${m(msg("Could not reach this machine."))} ${m(msg("Check that it is online and try again."))}`;

const errorToast = (title: string, description: string) =>
  toastManager.add(stackedThreadToast({ type: "error", title, description }));

/**
 * Teammates on this machine. Inviting writes their brain record and mints a pairing link that
 * signs them in as themselves; removing revokes their sessions and unused links here.
 */
export function CompanyPeopleSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const listing = useAtomValue(
    companyBrainEnvironment.collections({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const canManage = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  const [inviting, setInviting] = useState(false);
  const collections = AsyncResult.getOrElse(listing, () => null)?.collections ?? [];
  const people = collections.find((collection) => collection.id === MEMBERS_COLLECTION) ?? null;

  return (
    <section aria-labelledby="company-hub-people" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="company-hub-people" className="text-sm font-medium text-muted-foreground">
          <T>People</T>
        </h2>
        {canManage ? (
          <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setInviting(true)}>
            <UserPlusIcon aria-hidden />
            <T context="verb">Invite</T>
          </Button>
        ) : null}
      </div>
      <TeamJoinLinksCard environmentId={props.environmentId} projectId={props.projectId} />
      {listing._tag === "Failure" ? (
        <p role="alert" className="text-sm text-destructive">
          {brainFailure(listing.cause).message}
        </p>
      ) : listing._tag === "Initial" ? null : people === null ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UsersIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Just you so far</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Invite a teammate to work on this machine.</T>{" "}
              <T>
                They get a link that signs them in as themselves, so everyone can see who started
                what.
              </T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <PeopleRoster
          environmentId={props.environmentId}
          projectId={props.projectId}
          collection={people}
          canManage={canManage}
        />
      )}
      {inviting ? (
        <InviteDialog
          environmentId={props.environmentId}
          projectId={props.projectId}
          hasCollection={people !== null}
          onClose={() => setInviting(false)}
        />
      ) : null}
    </section>
  );
}

function PeopleRoster(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly collection: CompanyBrainCollection;
  readonly canManage: boolean;
}) {
  const listing = useAtomValue(
    companyBrainEnvironment.records({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, collection: props.collection.id },
    }),
  );
  const members = (AsyncResult.getOrElse(listing, () => null)?.records ?? []).map(memberFromRecord);
  if (members.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>
          Invite someone with <span className="font-medium">Invite</span>.
        </T>
      </p>
    );
  }
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {members.map((member) =>
        props.canManage ? (
          <ManagedMemberCard
            key={member.recordId}
            environmentId={props.environmentId}
            projectId={props.projectId}
            member={member}
          />
        ) : (
          <MemberCard key={member.recordId} member={member} />
        ),
      )}
    </div>
  );
}

function MemberCard(props: {
  readonly member: Member;
  readonly status?: string;
  readonly actions?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/70 bg-background/70 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{props.member.name}</span>
        {props.member.role === "admin" ? (
          <Badge variant="secondary">
            <T context="role">Admin</T>
          </Badge>
        ) : null}
        {props.actions}
      </div>
      {props.member.email !== "" ? (
        <span className="truncate text-xs text-muted-foreground">{props.member.email}</span>
      ) : null}
      {props.status ? <span className="text-xs text-muted-foreground">{props.status}</span> : null}
    </div>
  );
}

function ManagedMemberCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly member: Member;
}) {
  const machines = useCompanyMachines(props.environmentId, props.projectId);
  const accessLists = useAtomValue(
    authAccessListAtom(environmentIdsKey(machines.map((machine) => machine.environmentId))),
  );
  const snapshots = accessLists.map((result) =>
    accessSnapshotOf(AsyncResult.getOrElse(result, () => null)),
  );
  // The company's own machine is always first.
  const snapshot = snapshots[0] ?? null;
  const held = snapshot === null ? null : memberAccess(snapshot, props.member.recordId);
  const plan = removalPlan({ memberId: props.member.recordId, machines, snapshots });
  const revoke = useAtomCommand(companyMembers.revoke, { label: "remove teammate" });
  const deleteRecord = useAtomCommand(companyBrainEnvironment.deleteRecord, {
    label: "remove teammate record",
  });
  const [linkFor, setLinkFor] = useState<Member | null>(null);
  const [removing, setRemoving] = useState(false);
  const gt = useGT();

  const status =
    held === null
      ? undefined
      : held.sessions.some((session) => session.connected)
        ? gt({ context: "presence" })`Online`
        : held.sessions.length > 0
          ? gt({ context: "presence" })`Signed in`
          : held.pairingLinks.length > 0
            ? gt`Invite not used yet`
            : gt`No access on this machine`;

  // Access on every company machine goes first, so the record never outlives it unnoticed.
  const remove = async () => {
    for (const machine of plan.revoke) {
      const revoked = await revoke({
        environmentId: machine.environmentId,
        input: { sessionIds: machine.sessionIds, pairingLinkIds: machine.pairingLinkIds },
      });
      if (revoked._tag === "Failure") {
        errorToast(
          m(msg("Could not remove access")),
          failureMessage(squashAtomCommandFailure(revoked)),
        );
        return;
      }
    }
    const deleted = await deleteRecord({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        collection: CompanyBrainCollectionId.make(MEMBERS_COLLECTION),
        recordId: props.member.recordId,
      },
    });
    setRemoving(false);
    if (deleted._tag === "Failure") {
      errorToast(
        m(msg("Access removed, but the record stayed")),
        brainFailure(deleted.cause).message,
      );
    }
  };

  return (
    <>
      <MemberCard
        member={props.member}
        {...(status === undefined ? {} : { status })}
        actions={
          <Menu>
            <MenuTrigger
              render={<Button size="icon-xs" variant="ghost" aria-label={gt`Teammate actions`} />}
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setLinkFor(props.member)}>
                <T>New invite link</T>
              </MenuItem>
              <MenuItem variant="destructive" onClick={() => setRemoving(true)}>
                <T>Remove from company</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        }
      />
      {linkFor !== null ? (
        <InviteLinkDialog
          environmentId={props.environmentId}
          member={linkFor}
          onClose={() => setLinkFor(null)}
        />
      ) : null}
      <Dialog open={removing} onOpenChange={setRemoving}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>
                Remove <Var>{props.member.name}</Var>?
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Signs them out of the company's machines, cancels unused invite links and deletes
                their record.
              </T>{" "}
              <T>Threads they started stay, so you can still read and continue them.</T>
            </DialogDescription>
          </DialogHeader>
          {plan.unchecked.length > 0 ? (
            <DialogPanel>
              <p className="text-sm text-muted-foreground">
                <T>
                  Couldn't check <Var>{plan.unchecked.join(", ")}</Var>.
                </T>{" "}
                <T>
                  Any access they have there stays until an admin of that machine takes it away
                  under Machines.
                </T>
              </p>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T context="verb">Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              variant="destructive"
              disabled={snapshot === null}
              onClick={() => void remove()}
            >
              <T context="verb">Remove</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function InviteDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly hasCollection: boolean;
  readonly onClose: () => void;
}) {
  const saveCollection = useAtomCommand(companyBrainEnvironment.saveCollection, {
    label: "add people collection",
  });
  const saveRecord = useAtomCommand(companyBrainEnvironment.saveRecord, {
    label: "add teammate",
  });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<MemberRole>("member");
  const [saving, setSaving] = useState(false);
  const [invited, setInvited] = useState<Member | null>(null);
  const gt = useGT();

  if (invited !== null) {
    return (
      <InviteLinkDialog
        environmentId={props.environmentId}
        member={invited}
        onClose={props.onClose}
      />
    );
  }

  const submit = async () => {
    if (name.trim() === "" || saving) return;
    setSaving(true);
    if (!props.hasCollection) {
      const created = await saveCollection({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          collection: CompanyBrainCollectionId.make(MEMBERS_COLLECTION),
          label: MEMBERS_COLLECTION_LABEL,
          description: MEMBERS_DESCRIPTION,
        },
      });
      if (created._tag === "Failure") {
        setSaving(false);
        errorToast(m(msg("Could not add the people list")), brainFailure(created.cause).message);
        return;
      }
    }
    const saved = await saveRecord({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        collection: CompanyBrainCollectionId.make(MEMBERS_COLLECTION),
        title: name.trim(),
        set: memberFields({ email, role }),
      },
    });
    setSaving(false);
    if (saved._tag === "Failure") {
      errorToast(m(msg("Could not add teammate")), brainFailure(saved.cause).message);
      return;
    }
    setInvited(memberFromRecord(saved.value));
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Invite a teammate</T>
          </DialogTitle>
          <DialogDescription>
            <T>They join this company and work on this machine as themselves.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="invite-name">
                <T>Name</T>
              </Label>
              <Input
                id="invite-name"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="invite-email">
                <T>Email</T>
              </Label>
              <Input
                id="invite-email"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>
                <T context="role">Role</T>
              </Label>
              <ToggleGroup
                aria-label={gt({ context: "role" })`Role`}
                className="w-full *:flex-1"
                value={[role]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "admin" || value === "member") setRole(value);
                }}
              >
                <Toggle value="member">
                  <T context="role">Member</T>
                </Toggle>
                <Toggle value="admin">
                  <T context="role">Admin</T>
                </Toggle>
              </ToggleGroup>
              <p className="text-xs text-muted-foreground">
                {role === "admin" ? (
                  <T>Admins can invite people and change anyone's threads.</T>
                ) : (
                  <T>Members can see everyone's work and change the threads they start.</T>
                )}
              </p>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T context="verb">Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={name.trim() === "" || saving} onClick={() => void submit()}>
            <T>Create invite link</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Mints a fresh one-use link each time it opens: links are single-use by design. */
export function InviteLinkDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly member: Member;
  readonly onClose: () => void;
}) {
  const invite = useAtomCommand(companyMembers.invite, { label: "invite teammate" });
  const [minting, setMinting] = useState(false);
  const [link, setLink] = useState<
    | { readonly url: string; readonly isPublicTailscale: boolean; readonly notice?: string }
    | { readonly error: string }
    | null
  >(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const gt = useGT();

  const mint = async () => {
    setMinting(true);
    const minted = await invite({
      environmentId: props.environmentId,
      input: {
        memberId: props.member.recordId,
        label: props.member.name,
        ...(props.member.role === "admin" ? { scopes: COMPANY_ADMIN_SCOPES } : {}),
      },
    });
    setMinting(false);
    setLink(
      minted._tag === "Success"
        ? {
            url: memberInviteUrl(minted.value.host, minted.value.credential, {
              isPublicTailscale: minted.value.isPublicTailscale,
            }),
            isPublicTailscale: minted.value.isPublicTailscale,
            ...(minted.value.publicHostNotice === undefined
              ? {}
              : { notice: minted.value.publicHostNotice }),
          }
        : { error: failureMessage(squashAtomCommandFailure(minted)) },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>
              Invite link for <Var>{props.member.name}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Send this public Tailscale link to <Var>{props.member.name}</Var>.
            </T>{" "}
            <T>It works once in any browser, with no Tailscale account required.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {link === null ? (
            <Button size="sm" className="self-start" disabled={minting} onClick={() => void mint()}>
              {minting ? <T>Creating public link…</T> : <T>Create link</T>}
            </Button>
          ) : "error" in link ? (
            <p role="alert" className="text-sm text-destructive">
              {link.error}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Input readOnly value={link.url} aria-label={gt`Invite link`} className="min-w-0" />
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={gt`Copy invite link`}
                  onClick={() => copyToClipboard(link.url)}
                >
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                </Button>
              </div>
              {!link.isPublicTailscale && link.notice ? (
                <p className="text-xs text-muted-foreground">{link.notice}</p>
              ) : null}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
