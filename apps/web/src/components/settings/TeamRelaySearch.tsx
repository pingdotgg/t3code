import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayComplianceScopeEstimate,
  TeamRelayExport,
  TeamRelayFoundEvent,
  TeamRelayPerson,
} from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages, msg, plural, part } from "gt-react";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import {
  CONVERSATION_TYPES,
  EMPTY_FILTER_FORM,
  EVENT_TYPES,
  channelLabel,
  complianceScope,
  downloadBase64File,
  eventTypeOf,
  keyOwnerName,
  narrowsScope,
  searchFilters,
  type ConversationType,
  type DirectoryChannels,
  type EventType,
  type FilterForm,
} from "./teamRelay.logic";
import { FailureNote } from "./teamRelayCommon";
import {
  ChannelsField,
  CustodiansField,
  DateRange,
  DirectoryFailure,
  useComplianceCall,
  useComplianceDirectory,
} from "./teamRelayComplianceFields";

/** The relay answers an export in one piece up to about this size; bigger cases need a relay export. */
const ONE_PIECE_EXPORT_BYTES = 25 * 1024 * 1024;

export function SearchSection({
  environmentId,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
}) {
  const gt = useGT();
  const compliance = useComplianceCall(environmentId);
  const directory = useComplianceDirectory(environmentId);
  const [form, setForm] = useState<FilterForm>(EMPTY_FILTER_FORM);
  const [caseId, setCaseId] = useState("");
  const [events, setEvents] = useState<ReadonlyArray<TeamRelayFoundEvent> | null>(null);
  const [estimate, setEstimate] = useState<TeamRelayComplianceScopeEstimate | null>(null);
  const [bundle, setBundle] = useState<TeamRelayExport | null>(null);
  const [lastCall, setLastCall] = useState<"search" | "estimate" | "export">("search");
  const overview = useEnvironmentQuery(
    events ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
  );
  const filters = searchFilters(form);
  const narrowed = narrowsScope(form);
  const edit = (next: FilterForm) => {
    setForm(next);
    setEstimate(null);
  };
  const search = async () => {
    setLastCall("search");
    // The relay's own search covers every conversation and version; only a narrowed one needs the server.
    const result = await compliance.call(
      narrowed
        ? { _tag: "searchScope", scope: complianceScope(form) }
        : { _tag: "search", filters },
    );
    if (result?._tag === "search") setEvents(result.events);
  };
  const checkScope = async () => {
    setLastCall("estimate");
    const result = await compliance.call({ _tag: "estimateScope", scope: complianceScope(form) });
    if (result?._tag === "estimateScope") setEstimate(result.estimate);
  };
  const exportCase = async () => {
    if (caseId.trim() === "") return;
    setBundle(null);
    setLastCall("export");
    const result = await compliance.call({ _tag: "export", caseId: caseId.trim(), filters });
    if (result?._tag === "export") setBundle(result.export);
  };
  const tooBig = estimate !== null && estimate.bytes > ONE_PIECE_EXPORT_BYTES;
  const noConversations = form.conversationTypes.length === 0;
  return (
    <SettingsSection id="team-relay-search" title={gt`Search and export`}>
      <SettingsRow
        title={gt`Filters`}
        description={gt`Each search, scope check and export is recorded in the relay's audit log.`}
      >
        <div className="grid gap-2 px-4 pb-3 sm:grid-cols-2">
          <CustodiansField
            ids={form.custodians}
            people={directory.data?.people ?? people}
            onChange={(custodians) => edit({ ...form, custodians })}
          />
          <ChannelsField
            ids={form.channels}
            channels={directory.data?.channels ?? null}
            onChange={(channels) => edit({ ...form, channels })}
          />
          <Input
            aria-label={gt`Text`}
            placeholder={gt`Text (optional)`}
            value={form.text}
            onChange={(e) => edit({ ...form, text: e.currentTarget.value })}
          />
          <DateRange
            from={form.from}
            to={form.to}
            onChange={(from, to) => edit({ ...form, from, to })}
          />
        </div>
        <ConversationTypesField
          types={form.conversationTypes}
          onChange={(conversationTypes) => edit({ ...form, conversationTypes })}
        />
        <EventTypesField types={form.types} onChange={(types) => edit({ ...form, types })} />
        <label className="flex items-center gap-2 px-4 pb-3 text-sm">
          <Checkbox
            checked={form.includeVersions}
            onCheckedChange={(checked) => edit({ ...form, includeVersions: checked === true })}
          />
          {gt`Include edited and deleted versions`}
        </label>
        <DirectoryFailure directory={directory} />
        <div className="flex flex-wrap items-center justify-end gap-2 px-4 pb-3">
          <Button
            size="xs"
            variant="outline"
            disabled={compliance.disabled || noConversations}
            onClick={() => void checkScope()}
          >
            <T>Check scope</T>
          </Button>
          <Button
            size="xs"
            disabled={compliance.disabled || noConversations}
            onClick={() => void search()}
          >
            <T context="verb, runs a search">Search</T>
          </Button>
          <div className="w-full sm:w-40">
            <Input
              aria-label={gt`Export case ID`}
              placeholder={gt`Case ID for export`}
              value={caseId}
              onChange={(e) => setCaseId(e.currentTarget.value)}
            />
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={compliance.disabled || caseId.trim() === "" || narrowed || tooBig}
            onClick={() => void exportCase()}
          >
            <T context="verb, exports a case">Export</T>
          </Button>
        </div>
        {narrowed ? (
          <p className="px-4 pb-3 text-muted-foreground text-xs">
            {gt`Exports cover every conversation type and every version. Pick all conversation types and include edited and deleted versions to export.`}
          </p>
        ) : tooBig ? (
          <p className="px-4 pb-3 text-muted-foreground text-xs">
            {gt`This case is over 25 MB, too big to export here. Narrow the dates or people, or ask the relay's operator for a relay export.`}
          </p>
        ) : null}
      </SettingsRow>
      {compliance.failure?.status === 403 && lastCall === "export" ? (
        <SettingsRow
          title={gt`Export refused`}
          description={gt`The relay refused this export: ${{ detail: compliance.failure.detail }}. Large cases and relays with exports off go through the relay's own export command.`}
        />
      ) : compliance.failure ? (
        <FailureNote failure={compliance.failure.detail} />
      ) : null}
      {estimate ? <ScopeEstimate estimate={estimate} /> : null}
      {bundle ? <ExportResult bundle={bundle} caseId={caseId.trim()} /> : null}
      {events ? (
        <SearchResults
          events={events}
          name={(pubkey) => keyOwnerName(pubkey, people, overview.data?.people ?? null)}
          channels={directory.data?.channels ?? null}
        />
      ) : null}
    </SettingsSection>
  );
}

function ScopeEstimate({ estimate }: { readonly estimate: TeamRelayComplianceScopeEstimate }) {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`Effective scope`}
      description={
        <span className="grid gap-1">
          <span>
            {gt`${plural({ count: estimate.messages }, { one: part`${{ count: estimate.messages }} message`, other: part`${{ count: estimate.messages }} messages` })} · ${plural({ count: estimate.files }, { one: part`${{ count: estimate.files }} file`, other: part`${{ count: estimate.files }} files` })} · ${{ size: formatSize(estimate.bytes) }}`}
          </span>
          {estimate.confidentialMetadataOnly > 0 ? (
            <span>
              {gt`${plural({ count: estimate.confidentialMetadataOnly }, { one: part`${{ count: estimate.confidentialMetadataOnly }} confidential message is metadata only`, other: part`${{ count: estimate.confidentialMetadataOnly }} confidential messages are metadata only` })}: the relay can't read them.`}
            </span>
          ) : null}
          {estimate.messages >= 500 ? (
            <span>{gt`Counts stop at 500. Narrow the filters for an exact count.`}</span>
          ) : null}
        </span>
      }
    />
  );
}

const formatSize = (bytes: number) =>
  new Intl.NumberFormat(undefined, {
    style: "unit",
    unit: bytes < 1024 * 1024 ? "kilobyte" : "megabyte",
    maximumFractionDigits: 1,
  }).format(bytes / (bytes < 1024 * 1024 ? 1024 : 1024 * 1024));

const CONVERSATION_TYPE_LABELS = {
  public: msg("Public channels"),
  private: msg("Private channels"),
  dm: msg("Direct messages"),
  t3_thread: msg("Shared threads"),
  confidential_dm: msg("Confidential messages"),
} as const satisfies Record<ConversationType, unknown>;

/** Where to search; all are picked to start, since anything less leaves evidence out. */
function ConversationTypesField({
  types,
  onChange,
}: {
  readonly types: ReadonlyArray<ConversationType>;
  readonly onChange: (types: ReadonlyArray<ConversationType>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <fieldset className="grid gap-2 px-4 pb-3">
      <legend className="pb-1 text-muted-foreground text-xs">{gt`Conversations`}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {CONVERSATION_TYPES.map((type) => (
          <label key={type} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={types.includes(type)}
              onCheckedChange={(checked) =>
                onChange(
                  checked
                    ? CONVERSATION_TYPES.filter((t) => t === type || types.includes(t))
                    : types.filter((t) => t !== type),
                )
              }
            />
            {messages(CONVERSATION_TYPE_LABELS[type])}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function ExportResult({
  bundle,
  caseId,
}: {
  readonly bundle: TeamRelayExport;
  readonly caseId: string;
}) {
  const gt = useGT();
  const files = Object.entries(bundle.files);
  return (
    <SettingsRow
      title={gt`Export ready`}
      description={
        <span className="grid gap-1">
          <span>
            {gt`${plural({ count: bundle.events }, { one: part`${{ count: bundle.events }} event`, other: part`${{ count: bundle.events }} events` })}. Check the bundle offline against the manifest hash:`}
          </span>
          <code className="break-all text-xs">{bundle.manifestSha256}</code>
        </span>
      }
    >
      <ul className="grid gap-1 px-4 pb-3">
        {files.map(([path, base64]) => (
          <li key={path} className="flex items-center justify-between gap-2 text-sm">
            <code className="text-xs">{path}</code>
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Download ${{ path }}`}
              onClick={() => downloadBase64File(`${caseId}-${path}`, base64)}
            >
              <DownloadIcon className="size-3.5" />
            </Button>
          </li>
        ))}
      </ul>
    </SettingsRow>
  );
}

const EVENT_TYPE_LABELS = {
  messages: msg("Messages and replies"),
  edits: msg("Edits"),
  deletions: msg("Deletions"),
  reactions: msg("Reactions"),
  threads: msg("Shared thread activity"),
  membership: msg("Joins and leaves"),
} as const satisfies Record<EventType, unknown>;

/** What to search for, by what people did; none picked searches everything. */
function EventTypesField({
  types,
  onChange,
}: {
  readonly types: ReadonlyArray<EventType>;
  readonly onChange: (types: ReadonlyArray<EventType>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <fieldset className="grid gap-2 px-4 pb-3">
      <legend className="pb-1 text-muted-foreground text-xs">
        {gt`Include (all when none are picked)`}
      </legend>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {EVENT_TYPES.map((type) => (
          <label key={type} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={types.includes(type)}
              onCheckedChange={(checked) =>
                onChange(checked ? [...types, type] : types.filter((t) => t !== type))
              }
            />
            {messages(EVENT_TYPE_LABELS[type])}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function SearchResults({
  events,
  name,
  channels,
}: {
  readonly events: ReadonlyArray<TeamRelayFoundEvent>;
  readonly name: (pubkey: string) => string | null;
  readonly channels: DirectoryChannels;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const typeLabel = (kind: number) => {
    const type = eventTypeOf(kind);
    return type ? messages(EVENT_TYPE_LABELS[type]) : gt`Other event`;
  };
  return (
    <SettingsRow
      title={gt`${plural({ count: events.length }, { one: part`${{ count: events.length }} result`, other: part`${{ count: events.length }} results` })}`}
      description={
        events.length >= 500 ? gt`Showing the first 500. Narrow the filters to see the rest.` : null
      }
    >
      <ul className="grid max-h-96 gap-2 overflow-y-auto px-4 pb-3">
        {events.map((found) => (
          <li key={found.event.id} className="grid gap-0.5 rounded-md border px-3 py-2 text-sm">
            <span className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
              {formatDateTimeTimestamp(found.receivedAt, timestampFormat)}
              <span className="font-medium text-foreground">
                {name(found.event.pubkey) ?? gt`Unknown sender`}
              </span>
              {found.channel ? (
                <span>{channelLabel(channels, found.channel.id, gt`a channel`)}</span>
              ) : null}
              <Badge variant="outline">{typeLabel(found.event.kind)}</Badge>
              {found.hiddenAt ? (
                <Badge variant="outline">
                  <T>Deleted</T>
                </Badge>
              ) : null}
              {found.supersededBy ? (
                <Badge variant="outline">
                  <T>Edited</T>
                </Badge>
              ) : null}
            </span>
            <span className="whitespace-pre-wrap break-words">{found.event.content}</span>
          </li>
        ))}
      </ul>
    </SettingsRow>
  );
}
