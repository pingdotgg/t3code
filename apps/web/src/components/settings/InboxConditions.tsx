import { T, useGT } from "gt-react";
import {
  AtSignIcon,
  BookIcon,
  Building2Icon,
  CircleDashedIcon,
  CircleXIcon,
  EyeIcon,
  UsersIcon,
  MessageSquareWarningIcon,
  UserCheckIcon,
  CircleCheckIcon,
  GitCommitHorizontalIcon,
  InboxIcon,
  MailPlusIcon,
  MessagesSquareIcon,
  PlayIcon,
  ShieldAlertIcon,
  TagIcon,
  ShapesIcon,
  PlusIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useState } from "react";

import { parsePingValue, type InboxCondition, type InboxConditionKind } from "../inbox/inbox";
import { useInbox, useInboxSettings } from "../inbox/useInbox";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { PullRequestActorAvatar } from "../pullRequest/pullRequestPresentation";
import {
  Autocomplete,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompleteListHeading,
} from "../ui/autocomplete";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { useInboxRepositoryLists } from "~/state/pullRequests";

const ITEM_KINDS = ["org", "repo", "type", "state", "review", "author", "ping"] as const;
const ICONS = {
  org: Building2Icon,
  repo: BookIcon,
  type: ShapesIcon,
  state: CircleDashedIcon,
  review: UserCheckIcon,
  author: UserIcon,
  ping: AtSignIcon,
  newPing: AtSignIcon,
};

function useConditionLabels() {
  const gt = useGT();
  return {
    org: gt`Org`,
    repo: gt`Repo`,
    type: gt`Type`,
    state: gt`State`,
    review: gt`Review status`,
    author: gt`Author`,
    ping: gt`Ping`,
    newPing: gt`New ping`,
  };
}

const TYPE_ICONS: Record<string, typeof InboxIcon> = {
  pullRequest: PullRequestGlyph.pullRequest,
  issue: IssueGlyph.issue,
  Discussion: MessagesSquareIcon,
  Release: TagIcon,
  Commit: GitCommitHorizontalIcon,
  CheckSuite: CircleCheckIcon,
  WorkflowRun: PlayIcon,
  RepositoryInvitation: MailPlusIcon,
  RepositoryVulnerabilityAlert: ShieldAlertIcon,
  RepositoryDependabotAlertsThread: ShieldAlertIcon,
  SecurityAdvisory: ShieldAlertIcon,
  notification: InboxIcon,
  open: IssueGlyph.issue,
  closed: CircleXIcon,
  merged: PullRequestGlyph.merged,
  draft: PullRequestGlyph.draft,
  approved: CircleCheckIcon,
  changesRequested: MessageSquareWarningIcon,
  reviewRequired: UserCheckIcon,
};

function useValueLabels(kind: InboxConditionKind) {
  const gt = useGT();
  switch (kind) {
    case "type":
      // "notification" is the original catch-all and still matches every other notification.
      return new Map([
        ["pullRequest", gt`Pull request`],
        ["issue", gt`Issue`],
        ["Discussion", gt`Discussion`],
        ["Release", gt`Release`],
        ["Commit", gt`Commit`],
        ["CheckSuite", gt`Check suite`],
        ["WorkflowRun", gt`Workflow run`],
        ["RepositoryInvitation", gt`Invitation`],
        ["RepositoryVulnerabilityAlert", gt`Vulnerability alert`],
        ["RepositoryDependabotAlertsThread", gt`Dependabot alerts`],
        ["SecurityAdvisory", gt`Security advisory`],
        ["notification", gt`Other notifications`],
      ]);
    case "state":
      return new Map([
        ["open", gt`Open`],
        ["closed", gt`Closed`],
        ["merged", gt`Merged`],
        ["draft", gt`Draft`],
      ]);
    case "review":
      return new Map([
        ["approved", gt`Approved`],
        ["changesRequested", gt`Changes requested`],
        ["reviewRequired", gt`Review required`],
      ]);
    default:
      return null;
  }
}

const isPing = (kind: InboxConditionKind) => kind === "ping" || kind === "newPing";

function usePingLabel() {
  const gt = useGT();
  return (value: string) => {
    const ping = parsePingValue(value);
    if (!ping) return value;
    const who =
      ping.target === "me" ? gt`Me` : ping.target === "anyTeam" ? gt`Any of my teams` : ping.target;
    return ping.kind === "mention" ? gt`${{ who }} mention` : gt`${{ who }} review`;
  };
}

function AuthorAvatar({ login }: { login: string }) {
  const { suggestions } = useInboxSettings();
  const key = login.toLowerCase();
  const url = suggestions.avatarUrls.get(key);
  let avatarUrl = url?.startsWith("https://avatars.githubusercontent.com/") ? url : null;
  if (!avatarUrl) {
    const author = suggestions.authors.find((value) => value.toLowerCase() === key);
    if (author && /^[a-z0-9][a-z0-9-]{0,38}$/iu.test(author)) {
      avatarUrl = `https://github.com/${author}.png?size=80`;
    } else if (author && /^[a-z0-9][a-z0-9-]{0,38}\[bot\]$/iu.test(author)) {
      avatarUrl = `https://github.com/apps/${author.slice(0, -5)}.png?size=80`;
    }
  }
  return <PullRequestActorAvatar actor={{ login, name: null, avatarUrl }} className="size-3.5" />;
}

// Fetched only while a repository or organization editor is open, never on Inbox load.
function useAccessibleRepositories(enabled: boolean) {
  const { sync } = useInbox();
  const view = useInboxRepositoryLists(
    enabled
      ? sync
          .filter(({ offline, rateLimited }) => !offline && !rateLimited)
          .map(({ environmentId }) => ({ environmentId, input: {} }))
      : [],
  );
  const { suggestions } = useInboxSettings();
  const results = view.values.map(([, result]) => result);
  return {
    repositories: [...new Set(results.flatMap(({ repositories }) => repositories))],
    // Teams seen on inbox items still work when the credential cannot list teams.
    teams: [
      ...new Set([...results.flatMap(({ teams }) => teams ?? []), ...suggestions.teams]),
    ].sort((a, b) => a.localeCompare(b)),
    teamsMissing:
      results.length > 0 && results.every(({ teamsAccess }) => teamsAccess === "missing"),
    viewers: sync.map(({ viewer }) => viewer),
  };
}

const splitRepository = (value: string) => {
  const slash = value.indexOf("/");
  return slash === -1
    ? { owner: "", name: value }
    : { owner: value.slice(0, slash), name: value.slice(slash + 1) };
};

function SuggestedValues({
  kind,
  label,
  text,
  onChange,
}: {
  kind: InboxConditionKind;
  label: string;
  text: string;
  onChange: (text: string) => void;
}) {
  const gt = useGT();
  const { suggestions } = useInboxSettings();
  const { repositories: accessible, viewers } = useAccessibleRepositories(
    kind === "repo" || kind === "org",
  );
  const unique = (values: readonly string[]) => {
    const byKey = new Map<string, string>();
    for (const value of values)
      if (!byKey.has(value.toLowerCase())) byKey.set(value.toLowerCase(), value);
    return [...byKey.values()].sort((a, b) => a.localeCompare(b));
  };
  const options =
    kind === "repo"
      ? unique([...suggestions.repositories, ...accessible])
      : kind === "org"
        ? unique([
            ...suggestions.organizations,
            ...viewers,
            ...accessible.map((repository) => splitRepository(repository).owner),
          ])
        : // The signed-in accounts come first, then everyone else alphabetically.
          [
            ...unique(viewers),
            ...unique(suggestions.authors).filter(
              (login) => !viewers.some((viewer) => viewer.toLowerCase() === login.toLowerCase()),
            ),
          ];
  const split = text.lastIndexOf(",") + 1;
  const prefix = text.slice(0, split);
  const query = text.slice(split).trim().replace(/^@/, "").toLowerCase();
  const selected = new Set(
    prefix.split(",").map((value) => value.trim().replace(/^@/, "").toLowerCase()),
  );
  const matches = options
    .filter((value) => value.toLowerCase().includes(query) && !selected.has(value.toLowerCase()))
    .slice(0, 20);
  const Icon = ICONS[kind];
  return (
    <Autocomplete inline open mode="none" items={matches} value={text} onValueChange={onChange}>
      <AutocompleteInput
        autoFocus
        spellCheck={false}
        aria-label={label}
        placeholder={kind === "repo" ? gt`owner/repository` : label}
      />
      {matches.length > 0 && (
        <AutocompleteList scrollAreaClassName="max-h-40">
          <AutocompleteListHeading>
            {kind === "repo" ? gt`Repositories` : kind === "org" ? gt`Organizations` : gt`Authors`}
          </AutocompleteListHeading>
          {matches.map((value) => (
            <AutocompleteItem
              key={value}
              value={value}
              onClick={() => onChange(prefix ? `${prefix} ${value}` : value)}
            >
              {kind === "repo" ? (
                <AuthorAvatar login={splitRepository(value).owner} />
              ) : kind === "org" || kind === "author" ? (
                <AuthorAvatar login={value} />
              ) : (
                <Icon className="size-3.5 shrink-0" />
              )}
              {kind === "repo" ? (
                <span className="truncate">
                  <span className="text-muted-foreground">{splitRepository(value).owner}/</span>
                  {splitRepository(value).name}
                </span>
              ) : (
                <span className="truncate">{value}</span>
              )}
            </AutocompleteItem>
          ))}
        </AutocompleteList>
      )}
    </Autocomplete>
  );
}

function PingGrid({
  kind,
  checked,
  onChange,
}: {
  kind: InboxConditionKind;
  checked: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const { teams, teamsMissing, viewers } = useAccessibleRepositories(true);
  const viewer = viewers[0];
  const query = search.trim().toLowerCase();
  const rows = [
    { target: "me", label: gt`Me` },
    { target: "anyTeam", label: gt`Any of my teams` },
    ...teams.map((team) => ({ target: team, label: team })),
  ].filter(({ label }) => label.toLowerCase().includes(query));
  const value = (target: string, ping: "mention" | "reviewRequest") =>
    target === "me" ? ping : `${target}:${ping}`;
  const isChecked = (target: string, ping: "mention" | "reviewRequest") =>
    checked.some((candidate) => {
      const parsed = parsePingValue(candidate);
      return parsed?.target === target && parsed.kind === ping;
    });
  const toggle = (target: string, ping: "mention" | "reviewRequest", next: boolean) =>
    onChange(
      next
        ? [...checked, value(target, ping)]
        : checked.filter((candidate) => {
            const parsed = parsePingValue(candidate);
            return !(parsed?.target === target && parsed.kind === ping);
          }),
    );
  return (
    <div className="flex flex-col gap-2">
      {kind === "newPing" && (
        <p className="text-xs text-muted-foreground">
          <T>Only since you last marked the item done.</T>
        </p>
      )}
      <Input
        type="search"
        size="sm"
        aria-label={gt`Search teams`}
        placeholder={gt`Search teams`}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <div className="grid max-h-56 grid-cols-[1fr_auto_auto] items-center gap-x-4 gap-y-2 overflow-y-auto">
        <span className="text-xs font-medium text-muted-foreground">
          <T>Pinged</T>
        </span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <AtSignIcon className="size-3" />
          <T>Mention</T>
        </span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <EyeIcon className="size-3" />
          <T>Review</T>
        </span>
        {rows.map(({ target, label }) => (
          <Fragment key={target}>
            {target === "anyTeam" && <div className="col-span-3 h-px bg-border" />}
            <span className="flex min-w-0 items-center gap-2 text-sm">
              {target === "me" && viewer ? (
                <AuthorAvatar login={viewer} />
              ) : target === "me" ? (
                <UserIcon className="size-3.5 shrink-0" />
              ) : (
                <UsersIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{label}</span>
            </span>
            {(["mention", "reviewRequest"] as const).map((ping) => (
              <Checkbox
                key={ping}
                aria-label={`${label} ${ping === "mention" ? gt`Mention` : gt`Review`}`}
                checked={isChecked(target, ping)}
                onCheckedChange={(next) => toggle(target, ping, next)}
              />
            ))}
            {target === "anyTeam" && <div className="col-span-3 h-px bg-border" />}
          </Fragment>
        ))}
      </div>
      {teamsMissing && (
        <p className="text-xs text-muted-foreground">
          <T>Grant the read:org scope to GitHub to list all your teams.</T>
        </p>
      )}
    </div>
  );
}

function ConditionForm({
  kind,
  initial,
  onSave,
}: {
  kind: InboxConditionKind;
  initial: readonly string[];
  onSave: (condition: InboxCondition) => void;
}) {
  const labels = useConditionLabels();
  const choices = useValueLabels(kind);
  const [checked, setChecked] = useState(initial);
  const [search, setSearch] = useState("");
  const [text, setText] = useState(initial.join(", "));
  const values =
    choices || isPing(kind)
      ? checked
      : [
          ...new Set(
            text
              .split(",")
              .map((value) => value.trim().replace(/^@/, ""))
              .filter(Boolean),
          ),
        ];
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (values.length > 0) onSave({ kind, values });
      }}
    >
      <PopoverTitle>{labels[kind]}</PopoverTitle>
      {isPing(kind) ? (
        <PingGrid kind={kind} checked={checked} onChange={setChecked} />
      ) : choices ? (
        <>
          {kind === "type" && (
            <Input
              type="search"
              size="sm"
              aria-label={labels.type}
              placeholder={labels.type}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          )}
          <div className="flex max-h-48 flex-col gap-2 overflow-y-auto">
            {kind === "type" && (
              <span className="text-xs font-medium text-muted-foreground">
                <T>Types</T>
              </span>
            )}
            {Array.from(choices)
              .filter(([, label]) => label.toLowerCase().includes(search.trim().toLowerCase()))
              .map(([key, label]) => {
                const TypeIcon = TYPE_ICONS[key];
                return (
                  <label key={key} className="flex cursor-pointer items-center gap-2 text-sm">
                    <Checkbox
                      checked={checked.includes(key)}
                      onCheckedChange={(next) =>
                        setChecked(
                          next ? [...checked, key] : checked.filter((value) => value !== key),
                        )
                      }
                    />
                    {TypeIcon && <TypeIcon className="size-3.5 shrink-0 text-muted-foreground" />}
                    {label}
                  </label>
                );
              })}
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-1.5">
          <SuggestedValues kind={kind} label={labels[kind]} text={text} onChange={setText} />
          <p className="text-xs text-muted-foreground">
            <T>Separate values with commas to match any of them.</T>
          </p>
        </div>
      )}
      <div className="flex justify-end">
        <Button size="sm" type="submit" disabled={values.length === 0}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  );
}

function ConditionChip({
  condition,
  onSave,
  onRemove,
}: {
  condition: InboxCondition;
  onSave: (condition: InboxCondition) => void;
  onRemove: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { kind, values } = condition;
  const labels = useConditionLabels();
  const choices = useValueLabels(kind);
  const Icon = ICONS[kind];
  const pingLabel = usePingLabel();
  const title = values
    .map((value) => (isPing(kind) ? pingLabel(value) : (choices?.get(value) ?? value)))
    .join(", ");
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-muted ps-2 text-xs">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <InlineButton
              className="min-w-0 shrink"
              aria-label={gt`Edit ${{ condition: labels[kind] }} (${{ values: title }})`}
            />
          }
        >
          {kind === "author" && values.length > 0 ? (
            <span className="flex shrink-0 -space-x-1">
              {values.slice(0, 3).map((login) => (
                <AuthorAvatar key={login} login={login} />
              ))}
            </span>
          ) : (
            <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">
            {kind === "newPing" ? gt`New: ${{ values: title }}` : title}
          </span>
        </PopoverTrigger>
        <PopoverPopup align="start" width="sm">
          <ConditionForm
            kind={kind}
            initial={values}
            onSave={(next) => {
              onSave(next);
              setOpen(false);
            }}
          />
        </PopoverPopup>
      </Popover>
      <Button
        variant="ghost-muted"
        size="icon-xs"
        aria-label={gt`Remove ${{ condition: labels[kind] }}`}
        onClick={onRemove}
      >
        <XIcon />
      </Button>
    </span>
  );
}

export function InboxConditions({
  conditions,
  onChange,
}: {
  conditions: readonly InboxCondition[];
  onChange: (next: readonly InboxCondition[]) => void;
}) {
  const gt = useGT();
  const labels = useConditionLabels();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<InboxConditionKind | null>(null);
  const available = (candidate: InboxConditionKind) =>
    !conditions.some((condition) => condition.kind === candidate);
  const itemKinds = ITEM_KINDS.filter(available);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {conditions.map((condition) => (
        <ConditionChip
          key={condition.kind}
          condition={condition}
          onSave={(next) =>
            onChange(conditions.map((current) => (current.kind === next.kind ? next : current)))
          }
          onRemove={() => onChange(conditions.filter((current) => current.kind !== condition.kind))}
        />
      ))}
      {(itemKinds.length > 0 || available("newPing")) && (
        <Popover
          open={open}
          onOpenChange={(next) => {
            if (next) setKind(null);
            setOpen(next);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                size={conditions.length ? "icon-xs" : "xs"}
                variant="ghost-muted"
                aria-label={gt`Add condition`}
              />
            }
          >
            <PlusIcon />
            {conditions.length === 0 && <T>Add condition</T>}
          </PopoverTrigger>
          <PopoverPopup align="start" width="sm" padding={kind ? "default" : "compact"}>
            {kind ? (
              <ConditionForm
                kind={kind}
                initial={[]}
                onSave={(next) => {
                  onChange([...conditions, next]);
                  setOpen(false);
                }}
              />
            ) : (
              <div className="flex flex-col items-start gap-1">
                {itemKinds.length > 0 && (
                  <span className="text-xs font-medium text-muted-foreground">
                    <T>Item</T>
                  </span>
                )}
                {itemKinds.map((candidate) => {
                  const Icon = ICONS[candidate];
                  return (
                    <Button
                      key={candidate}
                      variant="ghost"
                      size="compact"
                      onClick={() => setKind(candidate)}
                    >
                      <Icon />
                      {labels[candidate]}
                    </Button>
                  );
                })}
                {available("newPing") && (
                  <>
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>New activity</T>
                    </span>
                    <Button variant="ghost" size="compact" onClick={() => setKind("newPing")}>
                      <AtSignIcon className="text-primary" />
                      <T>Ping</T>
                    </Button>
                  </>
                )}
              </div>
            )}
          </PopoverPopup>
        </Popover>
      )}
    </div>
  );
}
