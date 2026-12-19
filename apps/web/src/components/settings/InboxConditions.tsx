import { T, useGT } from "gt-react";
import {
  AtSignIcon,
  BookIcon,
  Building2Icon,
  CircleDashedIcon,
  CheckIcon,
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
import { foldSearchText } from "@t3tools/shared/path";
import { Fragment, useState, type ReactElement } from "react";

import { parsePingValue, type InboxCondition, type InboxConditionKind } from "../inbox/inbox";
import { useInbox, useInboxSettings } from "../inbox/useInbox";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { PullRequestActorAvatar } from "../pullRequest/pullRequestPresentation";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { cn } from "~/lib/utils";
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

function useConditionOptions(kind: InboxConditionKind, open: boolean) {
  const gt = useGT();
  const { suggestions } = useInboxSettings();
  const choices = useValueLabels(kind);
  const { repositories: accessible, viewers } = useAccessibleRepositories(
    open && (kind === "repo" || kind === "org"),
  );
  const unique = (values: readonly string[]) => {
    const byKey = new Map<string, string>();
    for (const value of values)
      if (!byKey.has(value.toLowerCase())) byKey.set(value.toLowerCase(), value);
    return [...byKey.values()].sort((a, b) => a.localeCompare(b));
  };
  const values = choices
    ? [...choices.keys()]
    : kind === "repo"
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
  const heading =
    kind === "org"
      ? gt`Orgs`
      : kind === "repo"
        ? gt`Repos`
        : kind === "type"
          ? gt`Types`
          : kind === "author"
            ? gt`Authors`
            : kind === "state"
              ? gt`State`
              : gt`Review status`;
  return { values, labelOf: (value: string) => choices?.get(value) ?? value, heading };
}

function OptionIcon({ kind, value }: { kind: InboxConditionKind; value: string }) {
  if (kind === "repo") return <AuthorAvatar login={splitRepository(value).owner} />;
  if (kind === "org" || kind === "author") return <AuthorAvatar login={value} />;
  const Icon = TYPE_ICONS[value] ?? ICONS[kind];
  return <Icon className="size-3.5 shrink-0" />;
}

function ConditionPicker({
  kind,
  selected,
  onToggle,
  open,
  onOpenChange,
  trigger,
}: {
  kind: InboxConditionKind;
  selected: readonly string[];
  onToggle: (value: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
}) {
  const gt = useGT();
  const combobox = useVirtualizedCombobox();
  const [query, setQuery] = useState("");
  const { values, labelOf, heading } = useConditionOptions(kind, open);
  const has = (list: readonly string[], value: string) =>
    list.some((candidate) => candidate.toLowerCase() === value.toLowerCase());
  const typed = query.trim().replace(kind === "author" ? /^@/ : /^$/, "");
  // Values saved earlier or typed by the user may not be in the suggestions.
  const known = [...selected.filter((value) => !has(values, value)), ...values];
  const needle = foldSearchText(typed);
  const matches = known.filter((value) =>
    foldSearchText(`${labelOf(value)} ${value}`).includes(needle),
  );
  // Typing a value that is not listed (such as a repository you cannot access yet) adds it as is.
  const KindIcon = ICONS[kind];
  const items =
    typed && !has(known, typed) ? (matches.length === 0 ? [typed] : [...matches, typed]) : matches;
  const custom = (value: string) => !has(known, value);
  const close = () => {
    setQuery("");
    combobox.clearHighlight();
  };
  return (
    <Combobox
      items={items}
      filteredItems={items}
      filter={null}
      autoHighlight
      virtualized
      open={open}
      value={null}
      itemToStringLabel={labelOf}
      onItemHighlighted={(value, details) => combobox.onItemHighlighted(open, value, details)}
      onOpenChange={(next, details) => {
        // Picking a row toggles it and keeps the list open for more.
        if (!next && details.reason === "item-press") return;
        if (!next) close();
        onOpenChange(next);
      }}
      onValueChange={(value) => {
        if (value) onToggle(value);
      }}
    >
      {trigger}
      <ComboboxPopup align="start" className="w-72 overflow-hidden">
        <ComboboxSearchInput
          aria-label={gt`Search`}
          placeholder={gt`Search`}
          icon={
            <KindIcon
              aria-hidden="true"
              className="pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55"
            />
          }
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <span className="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">{heading}</span>
        <ComboboxEmpty>
          <T>No matches found.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={items}
          controller={combobox}
          aria-multiselectable
          aria-label={heading}
          extraData={{ selected, kind }}
          searchQuery={query}
          renderItem={(value, index) => (
            <ComboboxItem
              key={value}
              index={index}
              aria-posinset={index + 1}
              aria-setsize={items.length}
              aria-selected={has(selected, value)}
              value={value}
            >
              {custom(value) && !has(selected, value) ? (
                <>
                  <PlusIcon className="size-3.5 shrink-0" />
                  <span className="truncate">{gt`Add ${{ value }}`}</span>
                </>
              ) : (
                <>
                  <OptionIcon kind={kind} value={value} />
                  {kind === "repo" ? (
                    <span className="truncate">
                      <span className="text-muted-foreground">{splitRepository(value).owner}/</span>
                      {splitRepository(value).name}
                    </span>
                  ) : (
                    <span className="truncate">{labelOf(value)}</span>
                  )}
                </>
              )}
              {has(selected, value) && <CheckIcon aria-hidden className="ms-auto size-3.5" />}
            </ComboboxItem>
          )}
        />
      </ComboboxPopup>
    </Combobox>
  );
}

function ConditionChip({
  condition,
  draft,
  onValues,
  onClose,
  onRemove,
}: {
  condition: InboxCondition;
  draft: boolean;
  onValues: (values: readonly string[]) => void;
  onClose: (empty: boolean) => void;
  onRemove: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(draft);
  const { kind, values } = condition;
  const labels = useConditionLabels();
  const choices = useValueLabels(kind);
  const pingLabel = usePingLabel();
  const Icon = ICONS[kind];
  const title = values
    .map((value) => (isPing(kind) ? pingLabel(value) : (choices?.get(value) ?? value)))
    .join(", ");
  const toggle = (value: string) => {
    const present = values.some((candidate) => candidate.toLowerCase() === value.toLowerCase());
    onValues(
      present
        ? values.filter((candidate) => candidate.toLowerCase() !== value.toLowerCase())
        : [...values, value],
    );
  };
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) onClose(values.length === 0);
  };
  const label = gt`Edit ${{ condition: labels[kind] }} (${{ values: title }})`;
  const content = (
    <>
      <Icon className={cn("size-3.5 shrink-0", kind !== "newPing" && "text-muted-foreground")} />
      {kind === "newPing" && <T>New</T>}
      {kind === "author" && values.length > 0 && (
        <span className="flex shrink-0 -space-x-1">
          {values.slice(0, 3).map((login) => (
            <AuthorAvatar key={login} login={login} />
          ))}
        </span>
      )}
      {values.length > 0 && <span className="min-w-0 max-w-48 truncate">{title}</span>}
    </>
  );
  const chipClassName = cn(
    "inline-flex min-w-0 max-w-full items-center gap-1 rounded-md ps-2 text-xs",
    kind === "newPing" ? "bg-primary/10 text-primary" : "bg-muted",
  );
  const triggerClassName = "min-w-0 shrink";
  return (
    <span className={chipClassName}>
      {isPing(kind) ? (
        <Popover open={open} onOpenChange={changeOpen}>
          <PopoverTrigger
            render={<InlineButton className={triggerClassName} aria-label={label} title={title} />}
          >
            {content}
          </PopoverTrigger>
          <PopoverPopup align="start" width="sm">
            <PingGrid kind={kind} checked={values} onChange={onValues} />
          </PopoverPopup>
        </Popover>
      ) : (
        <ConditionPicker
          kind={kind}
          selected={values}
          onToggle={toggle}
          open={open}
          onOpenChange={changeOpen}
          trigger={
            <ComboboxTrigger
              render={
                <InlineButton className={triggerClassName} aria-label={label} title={title} />
              }
            >
              {content}
            </ComboboxTrigger>
          }
        />
      )}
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
  // A new condition stays local until its first value is chosen, so nothing empty is saved.
  const [draft, setDraft] = useState<InboxConditionKind | null>(null);
  const available = (candidate: InboxConditionKind) =>
    candidate !== draft && !conditions.some((condition) => condition.kind === candidate);
  const itemKinds = ITEM_KINDS.filter(available);
  const chips: readonly InboxCondition[] = draft
    ? [...conditions, { kind: draft, values: [] }]
    : conditions;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {chips.map((condition) => (
        <ConditionChip
          key={condition.kind}
          condition={condition}
          draft={condition.kind === draft}
          onValues={(values) => {
            if (condition.kind === draft) {
              setDraft(null);
              if (values.length > 0) onChange([...conditions, { kind: condition.kind, values }]);
              return;
            }
            onChange(
              values.length > 0
                ? conditions.map((current) =>
                    current.kind === condition.kind ? { kind: current.kind, values } : current,
                  )
                : conditions,
            );
          }}
          onClose={(empty) => {
            if (!empty) return;
            if (condition.kind === draft) setDraft(null);
            else onChange(conditions.filter((current) => current.kind !== condition.kind));
          }}
          onRemove={() => {
            if (condition.kind === draft) setDraft(null);
            else onChange(conditions.filter((current) => current.kind !== condition.kind));
          }}
        />
      ))}
      {(itemKinds.length > 0 || available("newPing")) && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <Button
                size={chips.length ? "icon-xs" : "xs"}
                variant="ghost-muted"
                aria-label={gt`Add condition`}
              />
            }
          >
            <PlusIcon />
            {chips.length === 0 && <T>Add condition</T>}
          </PopoverTrigger>
          <PopoverPopup align="start" width="sm" padding="compact">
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
                    onClick={() => {
                      setDraft(candidate);
                      setOpen(false);
                    }}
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
                  <Button
                    variant="ghost"
                    size="compact"
                    onClick={() => {
                      setDraft("newPing");
                      setOpen(false);
                    }}
                  >
                    <AtSignIcon className="text-primary" />
                    <T>Ping</T>
                  </Button>
                </>
              )}
            </div>
          </PopoverPopup>
        </Popover>
      )}
    </div>
  );
}
