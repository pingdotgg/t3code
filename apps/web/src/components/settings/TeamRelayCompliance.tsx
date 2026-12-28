import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayHold, TeamRelayPerson, TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentSessionId } from "../../state/session";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { formatDateTimeTimestamp } from "../../timestampFormat";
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
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import {
  EMPTY_HOLD_FORM,
  editedHoldSpec,
  holdForm,
  holdSpec,
  personName,
  channelLabel,
  sessionIsHere,
  type DirectoryChannels,
  type HoldForm,
  type NamedPerson,
} from "./teamRelay.logic";
import {
  ConfirmActionButton,
  FailureNote,
  LoadFailedRow,
  useTeamRelayAdmin,
} from "./teamRelayCommon";
import {
  ChannelsField,
  CustodiansField,
  DateRange,
  DirectoryFailure,
  useComplianceCall,
  useComplianceDirectory,
} from "./teamRelayComplianceFields";
import { GoogleSignInButton, googleSignInSupported } from "./TeamRelayGoogleSignIn";
import { SearchSection } from "./TeamRelaySearch";

/**
 * Compliance for Compliance Officers: a step-up session opened with a fresh Google sign-in,
 * then legal holds, search and export. The relay audits every call made here. A session belongs
 * to the client that stepped up; holds and results show only there, and only while it lasts.
 */
export function TeamRelayComplianceSections({
  environmentId,
  status,
  googleClientId,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: TeamRelayStatus;
  readonly googleClientId: string;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
}) {
  const ownSessionId = useEnvironmentSessionId(environmentId);
  const session = status.complianceSession;
  const expired = useExpired(session?.expiresAt);
  const open = session !== null && !expired;
  const here = open && sessionIsHere(session, ownSessionId);
  return (
    <>
      <SessionSection
        environmentId={environmentId}
        session={open ? session : null}
        here={here}
        stepUpNonce={status.googleNonces?.stepUp}
        googleClientId={googleClientId}
      />
      {/* Unmounting drops every hold, result and download this client was shown. */}
      {here ? (
        <>
          <HoldsSection environmentId={environmentId} people={people} />
          <SearchSection environmentId={environmentId} people={people} />
        </>
      ) : null}
    </>
  );
}

/** True once `expiresAt` has passed, so results close on time even before status is read again. */
function useExpired(expiresAt: string | undefined) {
  const [expiredAt, setExpiredAt] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a session ends on the clock, not on an event
  useEffect(() => {
    if (expiresAt === undefined) return;
    const left = Date.parse(expiresAt) - Date.now();
    // setTimeout overflows past about 24.8 days; a session lasts an hour.
    const timer = window.setTimeout(
      () => setExpiredAt(expiresAt),
      Math.min(Math.max(left, 0), 2 ** 31 - 1),
    );
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  return expiresAt !== undefined && expiredAt === expiresAt;
}

function SessionSection({
  environmentId,
  session,
  here,
  stepUpNonce,
  googleClientId,
}: {
  readonly environmentId: EnvironmentId;
  readonly session: TeamRelayStatus["complianceSession"];
  readonly here: boolean;
  readonly stepUpNonce: string | undefined;
  readonly googleClientId: string;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const admin = useTeamRelayAdmin(environmentId);
  const startSession = (idToken: string) =>
    void admin.act({ _tag: "startComplianceSession", idToken });
  const end = () => void admin.act({ _tag: "endComplianceSession" });
  return (
    <SettingsSection id="team-relay-compliance" title={gt`Compliance`}>
      {session && here ? (
        <SettingsRow
          title={gt`Compliance session`}
          status={
            <Badge variant="success">{gt({ context: "compliance session state" })`Open`}</Badge>
          }
          description={gt`Open on this device until ${{ time: formatDateTimeTimestamp(session.expiresAt, timestampFormat) }}. Holds and results close when it ends.`}
          control={
            <Button size="xs" variant="outline" disabled={admin.disabled} onClick={end}>
              <T>End session</T>
            </Button>
          }
        />
      ) : session ? (
        <SettingsRow
          title={gt`Compliance session`}
          status={
            <Badge variant="warning">
              {gt({ context: "compliance session state" })`Open on another device`}
            </Badge>
          }
          description={gt`Your session is open in another client of this server until ${{ time: formatDateTimeTimestamp(session.expiresAt, timestampFormat) }}. Holds and search stay there. To work here, end it and step up again.`}
          control={
            <ConfirmActionButton
              label={<T>End session</T>}
              title={gt`End the compliance session on the other device?`}
              description={gt`Holds and results open there close at once. You can step up again here with a fresh Google sign-in.`}
              disabled={admin.disabled}
              onConfirm={end}
            />
          }
        />
      ) : (
        <SettingsRow
          title={gt`Start a compliance session`}
          description={
            googleClientId === ""
              ? gt`Compliance sessions need Google sign-in. Set the Google client ID above.`
              : googleSignInSupported()
                ? gt`Sign in with Google again to confirm it's you. A session lasts an hour and stays on this device.`
                : gt`Google sign-in works in a browser. Open this server in T3 Code on the web to start a session there.`
          }
          control={
            googleClientId !== "" && googleSignInSupported() && stepUpNonce && !admin.busy ? (
              <GoogleSignInButton
                clientId={googleClientId}
                nonce={stepUpNonce}
                onToken={startSession}
              />
            ) : null
          }
        />
      )}
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}

function HoldsSection({
  environmentId,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const holds = useEnvironmentQuery(
    teamRelayEnvironment.holds({ environmentId, input: {} }),
    messages,
  );
  const admin = useTeamRelayAdmin(environmentId);
  const directory = useComplianceDirectory(environmentId);
  const [form, setForm] = useState(EMPTY_HOLD_FORM);
  const spec = holdSpec(form);
  const create = async () => {
    if (spec && (await admin.act({ _tag: "createHold", hold: spec }))) setForm(EMPTY_HOLD_FORM);
  };
  return (
    <SettingsSection id="team-relay-holds" title={gt`Legal holds`}>
      <SettingsRow
        title={gt`Place a hold`}
        description={gt`Held messages can't be deleted, even by retention. Custodians bring in everything they wrote and every channel they were in; with no custodians or channels, a hold covers everything in its dates.`}
      >
        <div className="px-4 pb-3">
          <HoldFields
            form={form}
            onChange={setForm}
            people={directory.data?.people ?? people}
            channels={directory.data?.channels ?? null}
          />
        </div>
        <DirectoryFailure directory={directory} />
        <div className="flex justify-end px-4 pb-3">
          <Button size="xs" disabled={admin.disabled || !spec} onClick={() => void create()}>
            <T>Place hold</T>
          </Button>
        </div>
      </SettingsRow>
      <FailureNote failure={admin.failure} />
      {holds.data === null && holds.isPending ? (
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-8 w-full" />
        </div>
      ) : holds.data === null ? (
        <LoadFailedRow
          title={gt`Could not load holds`}
          error={holds.error}
          onRetry={holds.refresh}
        />
      ) : holds.data.length === 0 ? (
        <SettingsRow title={gt`No holds yet`} />
      ) : (
        holds.data.map((hold) => (
          <HoldRow
            key={hold.id}
            environmentId={environmentId}
            hold={hold}
            people={directory.data?.people ?? people}
            channels={directory.data?.channels ?? null}
            disabled={admin.disabled}
            onRelease={() => void admin.act({ _tag: "releaseHold", holdId: hold.id })}
            onChanged={holds.refresh}
          />
        ))
      )}
    </SettingsSection>
  );
}

/** A hold's terms; the same fields place a hold and edit one. */
function HoldFields({
  form,
  onChange,
  people,
  channels,
}: {
  readonly form: HoldForm;
  readonly onChange: (form: HoldForm) => void;
  readonly people: ReadonlyArray<NamedPerson> | null;
  readonly channels: DirectoryChannels;
}) {
  const gt = useGT();
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <Input
        aria-label={gt`Case ID`}
        placeholder={gt`Case ID`}
        value={form.caseId}
        onChange={(e) => onChange({ ...form, caseId: e.currentTarget.value })}
      />
      <Input
        aria-label={gt`Hold name`}
        placeholder={gt`Name (optional)`}
        value={form.name}
        onChange={(e) => onChange({ ...form, name: e.currentTarget.value })}
      />
      <CustodiansField
        ids={form.custodians}
        people={people}
        onChange={(custodians) => onChange({ ...form, custodians })}
      />
      <ChannelsField
        ids={form.channels}
        channels={channels}
        onChange={(channels) => onChange({ ...form, channels })}
      />
      <Input
        aria-label={gt`Text query`}
        placeholder={gt`Text query (optional)`}
        value={form.query}
        onChange={(e) => onChange({ ...form, query: e.currentTarget.value })}
      />
      <DateRange
        from={form.from}
        to={form.to}
        onChange={(from, to) => onChange({ ...form, from, to })}
      />
    </div>
  );
}

function holdScope(
  hold: TeamRelayHold,
  people: ReadonlyArray<NamedPerson> | null,
  channels: DirectoryChannels,
  everything: string,
  unknownChannel: string,
) {
  const parts = [
    ...hold.custodians.map((id) => personName(people, id)),
    ...hold.channels.map((id) => channelLabel(channels, id, unknownChannel)),
  ];
  return parts.length === 0 ? everything : parts.join(", ");
}

function HoldRow({
  environmentId,
  hold,
  people,
  channels,
  disabled,
  onRelease,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly hold: TeamRelayHold;
  readonly people: ReadonlyArray<NamedPerson> | null;
  readonly channels: DirectoryChannels;
  readonly disabled: boolean;
  readonly onRelease: () => void;
  /** A new version was saved, or someone else's turned up. */
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const compliance = useComplianceCall(environmentId);
  const [versions, setVersions] = useState<ReadonlyArray<TeamRelayHold> | null>(null);
  const toggleHistory = async () => {
    if (versions) return setVersions(null);
    const result = await compliance.call({ _tag: "holdHistory", holdId: hold.id });
    if (result?._tag === "holdHistory") setVersions(result.versions);
  };
  const everything = gt`Everything in its dates`;
  const unknownChannel = gt`a channel`;
  const scope = (version: TeamRelayHold) =>
    holdScope(version, people, channels, everything, unknownChannel);
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {hold.name ? gt`${{ caseId: hold.caseId }} · ${{ name: hold.name }}` : hold.caseId}
          {hold.status === "active" ? (
            <Badge variant="warning">
              <T context="legal hold state">Active</T>
            </Badge>
          ) : (
            <Badge variant="outline">
              <T context="legal hold state">Released</T>
            </Badge>
          )}
        </span>
      }
      description={gt`Version ${{ version: hold.version }} · ${{ scope: scope(hold) }}`}
      control={
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={compliance.disabled}
            onClick={() => void toggleHistory()}
          >
            {versions ? (
              <T>Hide history</T>
            ) : (
              <T context="version history of a legal hold">History</T>
            )}
          </Button>
          {hold.status === "active" ? (
            <EditHoldButton
              environmentId={environmentId}
              hold={hold}
              people={people}
              channels={channels}
              disabled={disabled}
              onChanged={onChanged}
            />
          ) : null}
          {hold.status === "active" ? (
            <ConfirmActionButton
              label={<T context="verb, ends a legal hold">Release</T>}
              title={gt`Release hold ${{ caseId: hold.caseId }}?`}
              description={gt`Messages it held can be deleted again, by people or by retention. The release is recorded as a new version in History. To protect them again, place a new hold.`}
              disabled={disabled}
              onConfirm={onRelease}
            />
          ) : null}
        </div>
      }
    >
      {compliance.failure ? <FailureNote failure={compliance.failure.detail} /> : null}
      {versions ? (
        <ol className="grid gap-1 px-4 pb-3 text-muted-foreground text-xs">
          {versions.map((version) => (
            <li key={version.version}>
              {gt`Version ${{ version: version.version }} · ${{ status: version.status === "active" ? gt`active` : gt`released` }} · ${{ time: formatDateTimeTimestamp(version.createdAt, timestampFormat) }} · ${{ name: personName(people, version.createdBy) }} · ${{ scope: scope(version) }}`}
            </li>
          ))}
        </ol>
      ) : null}
    </SettingsRow>
  );
}

/**
 * Edits a hold as a new version, saved only if nobody saved one since this was opened. If
 * someone did, their version is shown and nothing is written.
 */
function EditHoldButton({
  environmentId,
  hold,
  people,
  channels,
  disabled,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly hold: TeamRelayHold;
  readonly people: ReadonlyArray<NamedPerson> | null;
  readonly channels: DirectoryChannels;
  readonly disabled: boolean;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const compliance = useComplianceCall(environmentId);
  const [editing, setEditing] = useState<{ base: TeamRelayHold; form: HoldForm } | null>(null);
  const [newer, setNewer] = useState<TeamRelayHold | null>(null);
  const spec = editing ? editedHoldSpec(editing.form, editing.base) : null;
  const close = () => {
    setEditing(null);
    setNewer(null);
  };
  const save = async () => {
    if (!editing || !spec) return;
    const result = await compliance.call({
      _tag: "updateHold",
      holdId: editing.base.id,
      expectedVersion: editing.base.version,
      hold: spec,
    });
    if (result?._tag === "holdConflict") {
      setNewer(result.latestHold);
      onChanged();
    } else if (result?._tag === "holdUpdated") {
      close();
      onChanged();
    }
  };
  const scope = (version: TeamRelayHold) =>
    holdScope(version, people, channels, gt`Everything in its dates`, gt`a channel`);
  return (
    <>
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        onClick={() => setEditing({ base: hold, form: holdForm(hold) })}
      >
        <T context="verb, changes a legal hold">Edit</T>
      </Button>
      <Dialog open={editing !== null} onOpenChange={(open) => (open ? undefined : close())}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{gt`Edit hold ${{ caseId: hold.caseId }}`}</DialogTitle>
            <DialogDescription>
              {gt`Saving adds version ${{ version: (editing?.base.version ?? hold.version) + 1 }}. Earlier versions stay in History.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-3">
              {newer ? (
                <div role="alert" className="grid gap-1 rounded-md border px-3 py-2 text-sm">
                  <span className="font-medium">
                    {gt`Someone saved version ${{ version: newer.version }} while you were editing`}
                  </span>
                  <span className="text-muted-foreground">
                    {gt`It now covers: ${{ scope: scope(newer) }}. Your changes weren't saved. Start again from their version, or cancel.`}
                  </span>
                </div>
              ) : null}
              {editing ? (
                <HoldFields
                  form={editing.form}
                  onChange={(form) => setEditing({ ...editing, form })}
                  people={people}
                  channels={channels}
                />
              ) : null}
              {compliance.failure ? <FailureNote failure={compliance.failure.detail} /> : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            {newer ? (
              <Button
                onClick={() => {
                  setEditing({ base: newer, form: holdForm(newer) });
                  setNewer(null);
                }}
              >
                <T>Start from their version</T>
              </Button>
            ) : (
              <Button disabled={compliance.disabled || !spec} onClick={() => void save()}>
                <T>Save new version</T>
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
