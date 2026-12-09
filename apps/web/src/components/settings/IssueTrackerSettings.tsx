import { useAtomValue } from "@effect/atom-react";
import {
  boundIssueTrackerScopes,
  hasIssueTrackerTeams,
  issueTrackerBindInput,
  issueTrackerBindingFor,
  issueTrackerBindings,
  issueTrackerConnectFailure,
  issueTrackerScopeOptions,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ExternalLinkIcon, PlusIcon, XIcon } from "lucide-react";
import { useState, type ChangeEvent, type ElementType, type KeyboardEvent } from "react";
import type {
  EnvironmentId,
  IssueTrackerAuthentication,
  IssueTrackerConnection,
  IssueTrackerConnectionList,
  ProjectId,
} from "@t3tools/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { JiraIcon, LinearIcon } from "../Icons";
import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
import { CheckboxMark } from "../ui/checkbox";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type TrackerIcon = ElementType<{ className?: string }>;

/** Web art per tracker kind; the server supplies everything else about a tracker. */
const TRACKER_ICONS: Partial<Record<string, TrackerIcon>> = {
  jira: JiraIcon,
  linear: LinearIcon,
};

/**
 * Standalone issue trackers for one environment: connect each with a credential, and bind the
 * environment's projects to the tracker's scopes so their issues list beside the git
 * host's. Generic over the trackers the server reports; nothing here names Linear but its icon.
 */
export function IssueTrackerSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const title = gt`Issue trackers`;
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canAddAccounts =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueTrackerAccounts === true;
  const trackers = query.data?.trackers ?? [];
  const accounts = query.data?.accounts ?? [];
  if (query.data === null && query.isPending) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-8 w-full" />
        </div>
      </SettingsSection>
    );
  }
  if (query.data === null && query.error !== null) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <SettingsRow
          title={gt`Could not load issue trackers`}
          description={query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  if (trackers.length === 0) return null;
  return (
    <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
      {trackers.flatMap((tracker) => {
        const added = accounts.filter((account) => account.tracker === tracker.tracker);
        // Another account is added from the first one's row, which stays while any is connected.
        const canAddAccount = canAddAccounts && (tracker.connected || added.length > 0);
        return [tracker, ...added].map((account) => (
          <TrackerRow
            // Drafts belong to one environment; switching must not carry them over.
            key={`${tracker.tracker}-${account.accountId ?? ""}-${environmentId}`}
            environmentId={environmentId}
            tracker={account}
            bindings={issueTrackerBindings(query.data)}
            refreshing={query.isPending}
            refreshFailed={query.error !== null}
            canAddAccount={canAddAccount && account.accountId === undefined}
          />
        ));
      })}
    </SettingsSection>
  );
}

function TrackerRow({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
  canAddAccount,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
  readonly canAddAccount: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const Icon = TRACKER_ICONS[tracker.tracker];
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `connect ${tracker.displayName}`,
  });
  const [busy, setBusy] = useState(false);
  // Which form failed, so the new account's error is not shown under the saved one too.
  const [failure, setFailure] = useState<{
    readonly adding: boolean;
    readonly text: string;
  } | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const login = tracker.environmentLogin;
  const [authentication, setAuthentication] = useState<IssueTrackerAuthentication>(
    tracker.authentication ?? "token",
  );
  const environment = authentication === "environment" && login !== undefined;
  const fields = environment ? login.fields : (tracker.credential.fields ?? []);
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(tracker.fields ?? {});

  const submit = async (token: string | null | undefined, values = drafts, addAccount = false) => {
    const submittedFields =
      token === undefined ? (login?.fields ?? []) : (tracker.credential.fields ?? []);
    const missing = submittedFields.find((field) => !values[field.key]?.trim());
    if (token !== null && missing !== undefined) {
      setFailure({
        adding: addAccount,
        text: gt`Enter the ${{ field: missing.label.toLowerCase() }} first.`,
      });
      return false;
    }
    setBusy(true);
    setFailure(null);
    const result = await connect({
      environmentId,
      input: {
        tracker: tracker.tracker,
        ...(token === undefined ? { authentication: "environment" as const } : { token }),
        ...(addAccount ? { addAccount } : { accountId: tracker.accountId }),
        ...(token === null || submittedFields.length === 0
          ? {}
          : {
              fields: Object.fromEntries(
                submittedFields.map((field) => [field.key, values[field.key]!.trim()]),
              ),
            }),
      },
    });
    setBusy(false);
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result);
    setFailure({
      adding: addAccount,
      text: issueTrackerConnectFailure(error) ?? gt`The request failed.`,
    });
    return false;
  };

  const inputId = `issue-tracker-${tracker.tracker}-${tracker.accountId ?? ""}-${environmentId}`;
  const usable = tracker.connected && tracker.account !== null;
  const summary = issueTrackerSummary(tracker, bindings, messages);

  return (
    <div className="first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20">
      <div className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              {Icon ? <Icon className="size-4.5 text-foreground/80" /> : null}
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                  usable ? "bg-success" : "bg-muted-foreground/35",
                )}
              />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {tracker.displayName}
            </span>
            {tracker.workspace ? (
              <span className="truncate text-xs text-muted-foreground">{tracker.workspace}</span>
            ) : null}
            {tracker.connected && tracker.account === null ? (
              <Badge variant="destructive" size="sm">
                <T>Credential rejected</T>
              </Badge>
            ) : null}
          </div>
          <p className="text-xs leading-normal text-muted-foreground/80">{summary}</p>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => setIsExpanded((open) => !open)}
          aria-expanded={isExpanded}
          aria-label={gt`Toggle ${{ tracker: tracker.displayName }} details`}
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
          />
        </Button>
      </div>
      <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
        {/* Kept mounted so a pick awaiting its refresh stays locked when the panel is reopened. */}
        <CollapsibleContent keepMounted>
          {/* Locked while saving, so an edit made mid-request is not overwritten by the saved value. */}
          <fieldset disabled={!canEdit || busy} className="contents">
            <div className="px-3 pb-4 pt-1 sm:px-4">
              <TrackerAuthenticationRow
                tracker={tracker}
                value={authentication}
                onChange={(value) => {
                  setAuthentication(value);
                  setFailure(null);
                }}
              />
              <CredentialFieldRows
                tracker={tracker}
                fields={fields}
                inputId={inputId}
                values={drafts}
                onChange={setDrafts}
              />
              <SettingsRow
                title={
                  environment ? (
                    login.label
                  ) : (
                    <label htmlFor={inputId}>{tracker.credential.label}</label>
                  )
                }
                description={
                  <>
                    {environment ? login.description : <T>Stored on the server.</T>}
                    {!environment && tracker.credential.helpUrl ? (
                      <>
                        {" "}
                        <InlineButton
                          render={
                            <a
                              href={tracker.credential.helpUrl}
                              target="_blank"
                              rel="noreferrer noopener"
                            />
                          }
                        >
                          <T>Create one</T>
                          <ExternalLinkIcon aria-hidden className="size-3" />
                        </InlineButton>
                      </>
                    ) : null}
                    {failure && !failure.adding ? (
                      <span className="block text-destructive">{failure.text}</span>
                    ) : null}
                  </>
                }
                control={
                  <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
                    {environment ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void submit(undefined)}
                      >
                        {gt`Connect`}
                      </Button>
                    ) : (
                      <TrackerTokenInput
                        id={inputId}
                        configured={tracker.connected}
                        explicit={login !== undefined}
                        onSave={submit}
                      />
                    )}
                    {tracker.connected ? (
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost-destructive"
                        onClick={() => void submit(null)}
                        aria-label={gt`Disconnect ${{ tracker: tracker.displayName }}`}
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                }
              />
              {usable ? (
                <ProjectBindings
                  environmentId={environmentId}
                  tracker={tracker}
                  bindings={bindings}
                  refreshing={refreshing}
                  refreshFailed={refreshFailed}
                />
              ) : null}
              {canAddAccount ? (
                <AddAccountRow
                  tracker={tracker}
                  failure={failure?.adding ? failure.text : null}
                  onAdd={(token, values) => submit(token, values, true)}
                />
              ) : null}
            </div>
          </fieldset>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/** One picker per project of this environment: which of the tracker's scopes it reads, if any. */
function ProjectBindings({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const bind = useAtomCommand(issueTrackerEnvironment.bindProject, {
    label: `bind project to ${tracker.displayName}`,
  });
  const [picks, setPicks] = useState<Partial<Record<ProjectId, ReadonlyArray<string>>>>({});
  const [saving, setSaving] = useState(false);
  const held = Object.values(picks).some((scopes) => scopes !== undefined);
  if (held && !saving && !refreshing && !refreshFailed) setPicks({});
  const busy = saving || (held && refreshing);
  const bound = (projectId: ProjectId) =>
    picks[projectId] ?? boundIssueTrackerScopes(tracker, bindings[projectId]);
  if (projects.length === 0 || !hasIssueTrackerTeams(tracker, bindings)) return null;

  const change = async (projectId: ProjectId, scopes: ReadonlyArray<string>) => {
    if (busy) return;
    const binding = issueTrackerBindingFor(tracker, bound(projectId), scopes);
    const before = picks[projectId];
    setSaving(true);
    setPicks((current) => ({
      ...current,
      [projectId]: boundIssueTrackerScopes(tracker, binding ?? undefined),
    }));
    const result = await bind({
      environmentId,
      input: issueTrackerBindInput(projectId, tracker, binding),
    });
    if (result._tag !== "Success") setPicks((current) => ({ ...current, [projectId]: before }));
    setSaving(false);
  };

  return (
    <>
      <SettingsRow
        title={gt`Projects`}
        description={gt`Pick one or more ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`}
      />
      {projects.map((project) => {
        // A project bound to another tracker or account keeps that binding; this picker shows it unbound.
        const value = bound(project.id);
        const options = issueTrackerScopeOptions(tracker, value);
        return (
          <SettingsRow
            key={project.id}
            title={project.title}
            control={
              <Select
                multiple
                value={[...value]}
                disabled={busy}
                onValueChange={(next) => void change(project.id, next)}
              >
                <SelectTrigger
                  aria-label={gt`${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }} for ${{ project: project.title }}`}
                  className="w-full @min-[32rem]/settings-row:w-56"
                  size="sm"
                >
                  <SelectValue>
                    {value.length === 0
                      ? gt`Not bound`
                      : value
                          .map(
                            (key) => tracker.scopes.find((scope) => scope.key === key)?.name ?? key,
                          )
                          .join(", ")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {options.map((scope) => (
                    <SelectItem
                      key={scope.key}
                      value={scope.key}
                      disabled={!scope.addable}
                      // The checkbox marks each pick; Base UI's shading of selected rows reads as a cursor.
                      data-selected={undefined}
                    >
                      <span className="flex items-center gap-2">
                        <CheckboxMark checked={value.includes(scope.key)} />
                        {scope.name} ({scope.key})
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        );
      })}
    </>
  );
}

/** A credential for another account of the tracker, kept beside this one. */
/** What a tracker needs beside its secret, such as a Jira site and email. */
function CredentialFieldRows({
  tracker,
  fields = tracker.credential.fields ?? [],
  inputId,
  values,
  onChange,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly fields?: NonNullable<IssueTrackerConnection["credential"]["fields"]>;
  readonly inputId: string;
  readonly values: Readonly<Record<string, string>>;
  readonly onChange: (values: Readonly<Record<string, string>>) => void;
}) {
  return fields.map((field) => (
    <SettingsRow
      key={field.key}
      title={<label htmlFor={`${inputId}-${field.key}`}>{field.label}</label>}
      control={
        <div className="w-full min-w-0 @min-[32rem]/settings-row:w-56">
          <Input
            id={`${inputId}-${field.key}`}
            size="sm"
            autoComplete="off"
            spellCheck={false}
            placeholder={field.placeholder ?? undefined}
            value={values[field.key] ?? ""}
            onChange={(event) => onChange({ ...values, [field.key]: event.target.value })}
          />
        </div>
      }
    />
  ));
}

function TrackerAuthenticationRow({
  tracker,
  value,
  onChange,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly value: IssueTrackerAuthentication;
  readonly onChange: (value: IssueTrackerAuthentication) => void;
}) {
  const gt = useGT();
  const login = tracker.environmentLogin;
  if (!login) return null;
  return (
    <SettingsRow
      title={gt`Authentication`}
      control={
        <Select
          value={value}
          onValueChange={(next) => {
            if (next === "token" || next === "environment") onChange(next);
          }}
        >
          <SelectTrigger
            size="sm"
            aria-label={gt`Authentication`}
            className="w-full @min-[32rem]/settings-row:w-56"
          >
            <SelectValue>
              {value === "environment" ? login.label : tracker.credential.label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="token">{tracker.credential.label}</SelectItem>
            <SelectItem value="environment">{login.label}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

function TrackerTokenInput({
  id,
  configured,
  explicit,
  onSave,
}: {
  readonly id: string;
  readonly configured?: boolean;
  readonly explicit: boolean;
  readonly onSave: (token: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const save = (value: string) => {
    const token = value.trim();
    if (token)
      void onSave(token).then((saved) => {
        if (saved) setDraft("");
      });
  };
  return (
    <>
      <SecretInput
        id={id}
        size="sm"
        className="min-w-0 flex-1"
        configured={configured ?? false}
        value={explicit ? draft : ""}
        {...(explicit
          ? {
              onChange: (event: ChangeEvent<HTMLInputElement>) =>
                setDraft(event.currentTarget.value),
              onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229)
                  return;
                event.preventDefault();
                save(draft);
              },
            }
          : { onCommit: save })}
      />
      {explicit ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!draft.trim()}
          onClick={() => save(draft)}
        >
          {gt`Connect`}
        </Button>
      ) : null}
    </>
  );
}

function AddAccountRow({
  tracker,
  failure,
  onAdd,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly failure: string | null;
  readonly onAdd: (
    token: string | undefined,
    values: Readonly<Record<string, string>>,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  const [authentication, setAuthentication] = useState<IssueTrackerAuthentication>("token");
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const login = tracker.environmentLogin;
  const environment = authentication === "environment" && login !== undefined;
  const inputId = `issue-tracker-${tracker.tracker}-add-account`;
  const save = async (token: string | undefined) => {
    const added = await onAdd(token, values);
    if (added) {
      setAdding(false);
      setValues({});
      setAuthentication("token");
    }
    return added;
  };
  if (!adding) {
    return (
      <SettingsRow
        title={gt`Another account`}
        description={gt`Connect a second ${{ tracker: tracker.displayName }} workspace or user.`}
        control={
          <Button type="button" size="xs" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon className="size-3.5" />
            <T>Add account</T>
          </Button>
        }
      />
    );
  }
  return (
    <>
      <TrackerAuthenticationRow
        tracker={tracker}
        value={authentication}
        onChange={setAuthentication}
      />
      <CredentialFieldRows
        tracker={tracker}
        fields={environment ? login.fields : (tracker.credential.fields ?? [])}
        inputId={inputId}
        values={values}
        onChange={setValues}
      />
      <SettingsRow
        title={
          environment ? login.label : <label htmlFor={inputId}>{tracker.credential.label}</label>
        }
        description={
          <>
            {environment
              ? login.description
              : gt`For the new ${{ tracker: tracker.displayName }} account.`}
            {failure ? <span className="block text-destructive">{failure}</span> : null}
          </>
        }
        control={
          <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
            {environment ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void save(undefined)}
              >
                {gt`Connect`}
              </Button>
            ) : (
              <TrackerTokenInput id={inputId} explicit={login !== undefined} onSave={save} />
            )}
          </div>
        }
      />
    </>
  );
}
