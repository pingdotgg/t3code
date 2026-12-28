import { useAtomValue } from "@effect/atom-react";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayComplianceAction,
  TeamRelayComplianceResult,
} from "@t3tools/contracts/teamRelay";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { useAtomCommand } from "../../state/use-atom-command";
import { Input } from "../ui/input";
import { type DirectoryChannels, type NamedPerson } from "./teamRelay.logic";
import { LoadFailedRow, PeopleChips, PersonPicker } from "./teamRelayCommon";

/** Runs one audited compliance call and keeps the relay's refusal, with its HTTP status. */
export function useComplianceCall(environmentId: EnvironmentId) {
  const gt = useGT();
  const canRun = useAtomValue(teamRelayEnvironment.compliance.permissionAtom(environmentId));
  const run = useAtomCommand(teamRelayEnvironment.compliance, {
    label: "Team Relay compliance call",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ detail: string; status?: number } | null>(null);
  const call = async (
    action: TeamRelayComplianceAction,
  ): Promise<TeamRelayComplianceResult | null> => {
    setBusy(true);
    setFailure(null);
    const result = await run({ environmentId, input: action });
    setBusy(false);
    if (result._tag === "Success") return result.value;
    const error = squashAtomCommandFailure(result);
    const status =
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      typeof error.status === "number"
        ? error.status
        : undefined;
    setFailure({
      detail: teamRelayFailure(error) ?? gt`The request failed.`,
      ...(status === undefined ? {} : { status }),
    });
    return null;
  };
  return { call, busy, failure, disabled: !canRun || busy };
}

/**
 * The relay's people and channels for officers. Holds and search share one read, made when the
 * forms open; the relay audits each read, so it isn't refetched per render.
 */
export function useComplianceDirectory(environmentId: EnvironmentId) {
  return useEnvironmentQuery(
    teamRelayEnvironment.complianceDirectory({ environmentId, input: {} }),
  );
}

/** The pickers wait on the directory; when it can't be read, say so and offer to read it again. */
export function DirectoryFailure({
  directory,
}: {
  readonly directory: ReturnType<typeof useComplianceDirectory>;
}) {
  const gt = useGT();
  if (directory.data !== null || directory.isPending) return null;
  return (
    <LoadFailedRow
      title={gt`Could not load people and channels`}
      error={directory.error}
      onRetry={directory.refresh}
    />
  );
}

/** Channels picked by name from the directory; the picker waits until it's read. */
export function ChannelsField({
  ids,
  channels,
  onChange,
}: {
  readonly ids: ReadonlyArray<string>;
  readonly channels: DirectoryChannels;
  readonly onChange: (ids: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const add = (id: string) => onChange(ids.includes(id) ? ids : [...ids, id]);
  const nameOf = (id: string) => {
    const channel = channels?.find((candidate) => candidate.id === id);
    if (!channel) return gt`a channel`;
    return channel.archivedAt ? `#${channel.name} ${gt`(archived)`}` : `#${channel.name}`;
  };
  return (
    <div className="grid gap-1.5">
      <PersonPicker
        label={gt`Add channel`}
        people={(channels ?? [])
          .filter((channel) => !ids.includes(channel.id))
          .map((channel) => ({ id: channel.id, displayName: nameOf(channel.id) }))}
        onPick={add}
      />
      <PeopleChips
        ids={ids}
        people={ids.map((id) => ({ id, displayName: nameOf(id) }))}
        onRemove={(id) => onChange(ids.filter((existing) => existing !== id))}
      />
    </div>
  );
}

/** Custodians picked by name, from the directory or the Admin people list. */
export function CustodiansField({
  ids,
  people,
  onChange,
}: {
  readonly ids: ReadonlyArray<string>;
  readonly people: ReadonlyArray<NamedPerson> | null;
  readonly onChange: (ids: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const add = (id: string) => onChange(ids.includes(id) ? ids : [...ids, id]);
  return (
    <div className="grid gap-1.5">
      <PersonPicker
        label={gt`Add custodian`}
        people={(people ?? []).filter((person) => !ids.includes(person.id))}
        onPick={add}
      />
      <PeopleChips
        ids={ids}
        people={people}
        onRemove={(id) => onChange(ids.filter((existing) => existing !== id))}
      />
    </div>
  );
}

export function DateRange({
  from,
  to,
  onChange,
}: {
  readonly from: string;
  readonly to: string;
  readonly onChange: (from: string, to: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-2">
      <Input
        type="date"
        aria-label={gt`From (UTC)`}
        value={from}
        onChange={(e) => onChange(e.currentTarget.value, to)}
      />
      <Input
        type="date"
        aria-label={gt`To (UTC)`}
        value={to}
        onChange={(e) => onChange(from, e.currentTarget.value)}
      />
    </div>
  );
}
