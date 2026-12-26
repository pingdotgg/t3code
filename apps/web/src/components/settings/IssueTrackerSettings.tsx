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
import { MoreVertical } from "lucide-react";
import { type ElementType, useId, useState } from "react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerConnection, IssueTrackerConnectionList } from "@t3tools/contracts/issue";

import { useEnvironmentQuery } from "../../state/query";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { JiraIcon, LinearIcon } from "../Icons";
import { CheckboxMark } from "../ui/checkbox";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { ConnectMenu } from "./ConnectMenu";
import { SecretInput } from "./SecretInput";
import { useSettingsDetail } from "./SettingsDetail";
import { SETTINGS_DETAIL_ICON_CLASS_NAME, SettingsDetailHead } from "./SettingsDetailHead";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";
import { FieldProblem, RemoveSettingsItemDialog } from "./SettingsItemRow";
import { SettingsNote } from "./SettingsNote";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { SettingsStatusDot } from "./SettingsStatusDot";
import { useSearchableSetting } from "./settingsSearch";

type TrackerIconComponent = ElementType<{ className?: string }>;

/** Web art per tracker kind; the server supplies everything else about a tracker. */
const TRACKER_ICONS: Partial<Record<string, TrackerIconComponent>> = {
  jira: JiraIcon,
  linear: LinearIcon,
};

function TrackerIcon({ tracker }: { readonly tracker: string }) {
  const Icon = TRACKER_ICONS[tracker];
  return Icon ? <Icon /> : null;
}

const trackerId = (tracker: IssueTrackerConnection) =>
  `${tracker.tracker}:${tracker.accountId ?? ""}`;

type ConnectMode = "connect" | "replace" | "add";

/**
 * Standalone issue trackers for one environment: connect each with a credential, and bind the
 * environment's projects to the tracker's scopes so their issues list beside the git
 * host's. Generic over the trackers the server reports; nothing here names Linear but its icon.
 */
export function IssueTrackerSettings({
  environmentId,
  environmentName = null,
  searchTarget = true,
  openTracker,
  onOpen,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  /** Named only when several machines are in view, since trackers belong to one. */
  readonly environmentName?: string | null;
  readonly searchTarget?: boolean;
  /** The account open as its own page, in place of the list. */
  readonly openTracker: string | null;
  readonly onOpen: (id: string) => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { id } = useSearchableSetting()("issue-trackers");
  const [connecting, setConnecting] = useState<string | null>(null);
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canAddAccounts =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueTrackerAccounts === true;
  const trackers = query.data?.trackers ?? [];
  const accounts = query.data?.accounts ?? [];
  const bindings = issueTrackerBindings(query.data);
  const open = [...trackers, ...accounts].find(
    (tracker) => tracker.connected && trackerId(tracker) === openTracker,
  );
  if (open) {
    return (
      <TrackerPage
        key={trackerId(open)}
        environmentId={environmentId}
        tracker={open}
        bindings={bindings}
        refreshing={query.isPending}
        refreshFailed={query.error !== null}
        // Another account is added from the first one, which stays while any is connected.
        canAddAccount={canAddAccounts && open.accountId === undefined}
        onBack={onBack}
      />
    );
  }
  if (openTracker !== null) {
    return (
      <SettingsEmpty
        action={
          <Button size="sm" variant="outline" onClick={onBack}>
            <T>Go back</T>
          </Button>
        }
      >
        <T>This account is no longer connected.</T>
      </SettingsEmpty>
    );
  }
  if (query.data !== null && trackers.length === 0) return null;
  const inUse = trackers.flatMap((tracker) => [
    ...(tracker.connected ? [tracker] : []),
    ...accounts.filter((account) => account.tracker === tracker.tracker),
  ]);
  const available = trackers.filter((tracker) => !tracker.connected);
  const connectTarget = available.find((tracker) => tracker.tracker === connecting);
  return (
    <SettingsSection
      id={searchTarget ? id : undefined}
      title={
        environmentName === null
          ? gt`Issue trackers`
          : gt`Issue trackers on ${{ environment: environmentName }}`
      }
      headerAction={
        <ConnectMenu
          label={gt`Add tracker`}
          options={available.map((tracker) => ({
            id: tracker.tracker,
            name: tracker.displayName,
            icon: <TrackerIcon tracker={tracker.tracker} />,
            onOpen: () => setConnecting(tracker.tracker),
          }))}
        />
      }
    >
      {query.data === null && query.error !== null ? (
        <div className="py-3">
          <SettingsNote
            tone="danger"
            title={gt`Could not load issue trackers`}
            action={
              <Button size="sm" variant="outline" onClick={query.refresh}>
                <T>Try again</T>
              </Button>
            }
          >
            {query.error}
          </SettingsNote>
        </div>
      ) : query.data === null ? (
        <div className="flex min-h-14 items-center py-3">
          <Skeleton className="h-4 w-72" />
        </div>
      ) : (
        <>
          {inUse.map((tracker) => (
            <SettingsItem
              key={trackerId(tracker)}
              data-settings-list-item={`${environmentId}:tracker:${trackerId(tracker)}`}
              icon={<TrackerIcon tracker={tracker.tracker} />}
              name={tracker.displayName}
              badge={
                tracker.workspace ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {tracker.workspace}
                  </span>
                ) : undefined
              }
              status={{ tone: tracker.account === null ? "danger" : "success" }}
              detail={issueTrackerSummary(tracker, bindings, messages)}
              onOpen={() => onOpen(trackerId(tracker))}
            />
          ))}
          {inUse.length === 0 ? (
            <SettingsEmpty>
              <T>Add a tracker to see its issues next to those of your code host.</T>
            </SettingsEmpty>
          ) : null}
        </>
      )}
      {connectTarget ? (
        <TrackerCredentialDialog
          environmentId={environmentId}
          tracker={connectTarget}
          mode="connect"
          onClose={() => setConnecting(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

function TrackerPage({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
  canAddAccount,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
  readonly canAddAccount: boolean;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `disconnect ${tracker.displayName}`,
  });
  const [dialog, setDialog] = useState<"replace" | "add" | "disconnect" | null>(null);
  const rejected = tracker.account === null;
  const credential = tracker.credential.label;
  useSettingsDetail(tracker.displayName, onBack);

  return (
    <>
      <div className="space-y-4">
        <SettingsDetailHead
          icon={
            <span className={SETTINGS_DETAIL_ICON_CLASS_NAME}>
              <TrackerIcon tracker={tracker.tracker} />
            </span>
          }
          name={tracker.displayName}
          detail={
            <>
              <SettingsStatusDot tone={rejected ? "danger" : "success"} />
              <span className="min-w-0 truncate">
                {tracker.account !== null
                  ? gt`Connected as ${{ account: tracker.account }}`
                  : gt`Credential rejected`}
              </span>
              {tracker.workspace ? (
                <span className="min-w-0 truncate ps-1.5">{tracker.workspace}</span>
              ) : null}
            </>
          }
          actions={
            <Menu>
              <SharedTooltipTrigger
                render={
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost-muted"
                        aria-label={gt`More actions for ${{ name: tracker.displayName }}`}
                      />
                    }
                  />
                }
                label={gt`More actions`}
              >
                <MoreVertical />
              </SharedTooltipTrigger>
              <MenuPopup align="end">
                <MenuItem disabled={!canEdit} onClick={() => setDialog("replace")}>
                  {gt`Replace ${{ credential }}`}
                </MenuItem>
                {canAddAccount ? (
                  <MenuItem disabled={!canEdit} onClick={() => setDialog("add")}>
                    <T>Add another account</T>
                  </MenuItem>
                ) : null}
                <MenuSeparator />
                <MenuItem
                  variant="destructive"
                  disabled={!canEdit}
                  onClick={() => setDialog("disconnect")}
                >
                  <T>Disconnect</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          }
        />
        {rejected ? (
          <SettingsNote
            tone="danger"
            title={gt`${{ tracker: tracker.displayName }} rejected the saved credential`}
            action={
              <Button
                size="sm"
                variant="outline"
                disabled={!canEdit}
                onClick={() => setDialog("replace")}
              >
                <T>Replace</T>
              </Button>
            }
          >
            {tracker.detail}
          </SettingsNote>
        ) : null}
        {canEdit ? null : (
          <SettingsNote>
            <T>This connection cannot change issue trackers.</T>
          </SettingsNote>
        )}
      </div>
      {rejected ? null : (
        <ProjectBindings
          environmentId={environmentId}
          tracker={tracker}
          bindings={bindings}
          disabled={!canEdit}
          refreshing={refreshing}
          refreshFailed={refreshFailed}
        />
      )}
      {dialog === "replace" || dialog === "add" ? (
        <TrackerCredentialDialog
          environmentId={environmentId}
          tracker={tracker}
          mode={dialog}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "disconnect" ? (
        <RemoveSettingsItemDialog
          name={tracker.displayName}
          description={gt`Its saved credential is deleted from the server and its issues leave your projects. Nothing changes in ${{ tracker: tracker.displayName }}.`}
          onRemove={async () => {
            const result = await connect({
              environmentId,
              input: { tracker: tracker.tracker, token: null, accountId: tracker.accountId },
            });
            if (result._tag !== "Success") return false;
            onBack();
            return true;
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}

/** Asks for the tracker's secret, and what it needs beside it, such as a Jira site and email. */
function TrackerCredentialDialog({
  environmentId,
  tracker,
  mode,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly mode: ConnectMode;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `connect ${tracker.displayName}`,
  });
  const fields = tracker.credential.fields ?? [];
  const [values, setValues] = useState<Readonly<Record<string, string>>>(
    mode === "add" ? {} : (tracker.fields ?? {}),
  );
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const missing = (value: string | undefined) => attempted && !value?.trim();

  const submit = async () => {
    setAttempted(true);
    if (!token.trim() || fields.some((field) => !values[field.key]?.trim())) return;
    setSaving(true);
    setFailure(null);
    const result = await connect({
      environmentId,
      input: {
        tracker: tracker.tracker,
        token: token.trim(),
        ...(mode === "add" ? { addAccount: true } : { accountId: tracker.accountId }),
        ...(fields.length === 0
          ? {}
          : {
              fields: Object.fromEntries(
                fields.map((field) => [field.key, values[field.key]!.trim()]),
              ),
            }),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      onClose();
      return;
    }
    setFailure(
      issueTrackerConnectFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`,
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {mode === "replace"
              ? gt`Replace ${{ credential: tracker.credential.label }}`
              : mode === "add"
                ? gt`Add a ${{ tracker: tracker.displayName }} account`
                : gt`Connect ${{ tracker: tracker.displayName }}`}
          </DialogTitle>
          <DialogDescription>
            <T>The server keeps the credential and reads the issues.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {/* Locked while saving, so an edit made mid-request is not overwritten by the saved value. */}
            <fieldset disabled={!canEdit || saving} className="contents">
              {fields.map((field) => (
                <div key={field.key} className="grid gap-1.5">
                  <Label htmlFor={`${formId}-${field.key}`}>{field.label}</Label>
                  <Input
                    id={`${formId}-${field.key}`}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={field.placeholder ?? undefined}
                    value={values[field.key] ?? ""}
                    aria-invalid={missing(values[field.key])}
                    onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                  />
                  <FieldProblem>
                    {missing(values[field.key])
                      ? gt`Enter the ${{ field: field.label.toLowerCase() }} first.`
                      : null}
                  </FieldProblem>
                </div>
              ))}
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-token`}>{tracker.credential.label}</Label>
                <SecretInput
                  id={`${formId}-token`}
                  placeholder=""
                  value={token}
                  aria-invalid={missing(token)}
                  onChange={(event) => setToken(event.target.value)}
                />
                {missing(token) ? (
                  <FieldProblem>
                    {gt`Enter the ${{ field: tracker.credential.label }} first.`}
                  </FieldProblem>
                ) : tracker.credential.helpUrl ? (
                  <p className="text-xs text-muted-foreground">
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
                    </InlineButton>
                  </p>
                ) : null}
              </div>
              {canEdit ? null : (
                <SettingsNote>
                  <T>This connection cannot change issue trackers.</T>
                </SettingsNote>
              )}
              {failure ? <SettingsNote tone="danger">{failure}</SettingsNote> : null}
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="ghost" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} aria-busy={saving} disabled={saving || !canEdit}>
            {saving ? <Spinner /> : null}
            {mode === "replace" ? gt`Save` : gt`Connect`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** One picker per project of this environment: which of the tracker's scopes it reads, if any. */
function ProjectBindings({
  environmentId,
  tracker,
  bindings,
  disabled,
  refreshing,
  refreshFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly disabled: boolean;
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
  // Opened again mid-refresh, the list still shows the binding from before the last pick.
  const [stale, setStale] = useState(refreshing);
  if (stale && !refreshing) setStale(false);
  const held = Object.values(picks).some((scopes) => scopes !== undefined);
  if (held && !saving && !refreshing && !refreshFailed) setPicks({});
  const busy = disabled || saving || stale || (held && refreshing);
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
    <SettingsSection
      title={gt`Projects`}
      description={gt`Pick the ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s each project shows issues from. Agents file new issues in the first one unless asked for another.`}
    >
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
                  size="sm"
                >
                  <SelectValue>
                    {value.length === 0
                      ? gt({ context: "no issue tracker scope picked for a project" })`None`
                      : value
                          .map(
                            (key) => tracker.scopes.find((scope) => scope.key === key)?.name ?? key,
                          )
                          .join(", ")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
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
    </SettingsSection>
  );
}
