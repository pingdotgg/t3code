import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { matchingPeople, pingDirectory } from "@t3tools/client-runtime/state/ping-directory";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { WorkspacePageContainer } from "../../WorkspacePageContainer";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { TeamRelayAvatar } from "../TeamRelayAvatar";
import { TeamRelayPeopleProvider, useOpenTeamRelayProfile } from "../TeamRelayProfile";
import { usePresenceClock } from "../TeamRelayPresence";
import { usePingCards } from "../usePingSidebar";
import { useTeamRelayChatAction } from "../useTeamRelayChatAction";

export function PingDirectory({ environmentId }: { environmentId: EnvironmentId }) {
  const allowed = useAtomValue(teamRelayEnvironment.chatAction.permissionAtom(environmentId));
  const config = useServerConfigs().get(environmentId);
  const enabled = isPingFeatureOn(config, "directory");
  const messages = useMessages();
  const overview = useEnvironmentQuery(
    enabled && allowed ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
    messages,
  );
  const [query, setQuery] = useState("");
  const gt = useGT();
  if (config && (!enabled || !allowed)) return <Navigate to="/ping/chat" replace />;
  return (
    <div className="flex-1 overflow-y-auto">
      <WorkspacePageContainer width="wide" className="gap-4 py-6">
        <header>
          <h1 className="font-semibold text-xl">
            <T>People directory</T>
          </h1>
          <p className="text-messaging-muted text-sm">
            <T>
              People visible to you in Ping. Department and title come from shared TruSphere
              profiles.
            </T>
          </p>
        </header>
        <Input
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          aria-label={gt`Search people`}
          placeholder={gt`Search by name, department or title`}
        />
        {overview.data ? (
          <PingDirectoryPeople
            key={overview.data.me}
            environmentId={environmentId}
            overview={overview.data}
            query={query}
            filters
          />
        ) : overview.error ? (
          <div role="alert">
            {overview.error}{" "}
            <Button variant="outline" size="sm" onClick={() => overview.refresh()}>
              <T>Try again</T>
            </Button>
          </div>
        ) : (
          <p role="status">
            <T>Loading people…</T>
          </p>
        )}
      </WorkspacePageContainer>
    </div>
  );
}

export function usePingMessage(environmentId: EnvironmentId, onClose?: () => void) {
  const { act, busy, failure } = useTeamRelayChatAction(environmentId);
  const navigate = useNavigate();
  const message = async (pubkey: string) => {
    if (busy) return;
    const result = await act({ _tag: "startDm", people: [pubkey] });
    if (!result?.groupId) return;
    onClose?.();
    void navigate({ to: "/ping/chat", search: { c: "g:" + result.groupId } });
  };
  return { message, busy, failure };
}

interface Props {
  environmentId: EnvironmentId;
  overview: TeamRelayChatOverview;
  query: string;
  filters?: boolean;
  onClose?: () => void;
}
export function PingDirectoryPeople(props: Props) {
  const { overview, environmentId, onClose } = props;
  const dm = usePingMessage(environmentId, onClose);
  const now = usePresenceClock();
  return (
    <TeamRelayPeopleProvider
      environmentId={environmentId}
      overview={overview}
      live={null}
      now={now}
      onMessage={dm.message}
    >
      {dm.failure ? (
        <p role="alert" className="text-sm text-destructive">
          {dm.failure}
        </p>
      ) : null}
      <People {...props} dm={dm} />
    </TeamRelayPeopleProvider>
  );
}

function People({
  overview,
  environmentId,
  query,
  filters,
  dm,
}: Props & { dm: ReturnType<typeof usePingMessage> }) {
  const gt = useGT();
  const cards = usePingCards(environmentId, overview);
  const directory = pingDirectory(overview, cards.data?.cards);
  const [department, setDepartment] = useState("");
  const [title, setTitle] = useState("");
  const [count, setCount] = useState(50);
  const profile = useOpenTeamRelayProfile();
  const matches = matchingPeople(directory, query, department, title);
  return (
    <div className="grid gap-2">
      {filters ? (
        <div className="flex flex-wrap gap-2">
          {[
            {
              label: gt`All departments`,
              options: directory.departments,
              value: department,
              set: setDepartment,
            },
            { label: gt`All titles`, options: directory.titles, value: title, set: setTitle },
          ].map(({ label, options, value, set }) => (
            <select
              key={label}
              className="h-9 min-w-0 max-w-full rounded-md border bg-background px-2 text-sm"
              aria-label={label}
              value={value}
              onChange={(e) => set(e.currentTarget.value)}
            >
              <option value="">{label}</option>
              {options.map((option) => (
                <option key={option}>{option}</option>
              ))}
            </select>
          ))}
        </div>
      ) : null}
      {filters && !cards.isPending && cards.data?.source !== "trusphere" ? (
        <p role="status" className="text-messaging-muted text-sm">
          <T>TruSphere profiles are unavailable. Showing Ping names only.</T>
        </p>
      ) : null}
      {matches.length === 0 ? (
        <p role="status" className="text-messaging-muted text-sm">
          <T>No matching people.</T>
        </p>
      ) : null}
      <ul className="divide-y">
        {matches.slice(0, count).map((person) => (
          <li key={person.pubkey} className="flex items-center gap-2 py-1">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-3 rounded-md p-2 text-left hover:bg-messaging-selected focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onClick={() => profile?.(person.pubkey)}
            >
              <TeamRelayAvatar pubkey={person.pubkey} people={overview.people} size={32} />
              <span className="grid min-w-0 text-sm">
                <span dir="auto" className="truncate font-medium">
                  {person.name}
                </span>
                <span dir="auto" className="truncate text-messaging-muted text-xs">
                  {[person.title, person.department].filter(Boolean).join(" · ")}
                </span>
              </span>
            </button>
            {person.pubkey !== overview.me ? (
              <Button
                size="sm"
                variant="outline"
                disabled={dm.busy}
                aria-label={gt`Message ${{ name: person.name }}`}
                onClick={() => void dm.message(person.pubkey)}
              >
                <T>Message</T>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {matches.length > count ? (
        <Button variant="outline" onClick={() => setCount(count + 50)}>
          <T>Show more people</T>
        </Button>
      ) : null}
    </div>
  );
}
