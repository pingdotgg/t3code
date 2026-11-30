import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { KIN_RETRY } from "@t3tools/client-runtime/kin/kinAnswers";
import { KIN_BANK_SENDERS as BANK } from "@t3tools/client-runtime/kin/kinBankSenders";
import { KIN_BILL_SENDERS as BILLS } from "@t3tools/client-runtime/kin/kinBillSenders";
import {
  KIN_CONNECTIONS_COPY as COPY,
  KIN_CONNECTIONS_LIST as LIST,
  KIN_MAIL_COPY as MAIL,
  createKinConnectionActions,
  KIN_OWNER_CLIENT_SETUP,
  kinAddableServices,
  kinCompanyMail,
  kinConnectionDraft,
  kinConnectionDraftTyped,
  kinConnectionProvider,
  kinConnectionStatus,
  kinHeldSince,
  kinIsMailConnection,
  kinIsOwnerClientService,
  kinMailNeedingSignIn,
  kinServiceNote,
  kinServicesToAdd,
  kinWaitingCount,
  type KinConnectionDraft,
  type KinConnectionStatus,
} from "@t3tools/client-runtime/kin/kinConnections";
import {
  KIN_MAIL_RULES as RULES,
  KIN_MAIL_RULES_IDLE,
  kinMailRulesRead,
} from "@t3tools/client-runtime/kin/kinMailRules";
import { kinFold } from "@t3tools/client-runtime/kin/kinFold";
import { formatKinTime } from "@t3tools/client-runtime/kin/kinScreenState";
import { KIN_SETTINGS_COPY } from "@t3tools/client-runtime/kin/kinSettingsSpread";
import type {
  EnvironmentId,
  KinConnection,
  KinConnectionId,
  KinConnectionService,
  KinConnectionsView,
  KinOrgId,
} from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { PlusIcon } from "lucide-react";
import { useId, useState } from "react";

import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { useAtomCommand } from "../state/use-atom-command";
import { KinConnectionPage } from "./KinConnectionPage";
import { OwnerClientSetup, openSignInWindow, SignInWaiting } from "./KinConnectionSignIn";
import { KinGitHubConnect, KinGitHubPage } from "./KinGitHubConnect";
import { KinMyMailbox, KinPeopleMailboxes } from "./KinMyMailbox";
import { kinNewLeadTarget } from "./KinNewLeadButton";
import { useKinFormDiscard } from "./KinFormDiscard";
import { KinSocialConnect } from "./KinSocialConnect";
import { KinPicturesConnect } from "./KinPicturesConnect";
import { KinVisualHosts } from "./KinVisualHosts";
import { kinClient } from "./kinClient";
import { kinSettingsAtIn, kinSettingsFindIn } from "./kinSettingsAddress";
import { KinBankSendersSection } from "./settings/KinBankSendersSection";
import { KinBillSendersSection } from "./settings/KinBillSendersSection";
import { KinMailRulePage, KinMailRulesBlock } from "./settings/KinMailRules";
import {
  KinSettingsEmpty,
  KinSettingsLoadFailed,
  KinSettingsLoading,
  KinSettingsPage,
  KinSettingsRow,
  KinSettingsSection,
  KinSettingsShowAll,
  KinSettingsStatus,
} from "./settings/KinSettingsLayout";
import { KinSettingsSubpage } from "./settings/KinSettingsSubpage";
import { useKinHost, useKinHostAt } from "./useKinHost";
import { useKinBankSenders, useKinBillSenders } from "./useKinMoney";

type Target = { readonly environmentId: EnvironmentId; readonly orgId: KinOrgId };
/** The drill-in that replaces the list: one connection's page, or GitHub's. */
type Open =
  | {
      readonly kind: "connection";
      readonly id: string;
      /** Opened from the Needs attention notice: its sign-in confirmation opens with the page. */
      readonly signIn?: boolean;
    }
  | { readonly kind: "github" }
  | { readonly kind: "mailRules" }
  | { readonly kind: "bank" }
  | { readonly kind: "bills" }
  | {
      readonly kind: "rule";
      readonly id: string;
      readonly ruleId: string;
      /** Opened from the mailbox's Removed group. */
      readonly removed: boolean;
      /** Opened from every mailbox's rules, so Back returns there. */
      readonly fromAll: boolean;
    }
  /** Back on the list, so a search that landed on one mailbox's rules doesn't open it again. */
  | { readonly kind: "list" };
type Adding = { readonly title: string; readonly offered: ReadonlyArray<KinConnectionService> };

const isMailService = (service: KinConnectionService) =>
  service.service === "google" || service.service === "microsoft";

/** Settings → Connections: mail and calendar, GitHub, social, pictures, other services, then charts. */
export function KinConnectionsSettings() {
  const target = kinNewLeadTarget(useKinHost());
  return target === null ? (
    <KinSettingsPage>
      <KinSettingsSection>
        <KinSettingsEmpty>{COPY.noKin}</KinSettingsEmpty>
      </KinSettingsSection>
    </KinSettingsPage>
  ) : (
    <Connections environmentId={target.environmentId} orgId={target.orgId} />
  );
}

function Connections(props: Target) {
  const { environmentId, orgId } = props;
  const result = useAtomValue(kinClient.connections({ environmentId, input: { orgId } }));
  // A failed re-read keeps the last list; its time says how old it is.
  const view = Option.getOrNull(AsyncResult.value(result));
  const host = useKinHostAt(environmentId);
  // Stale only when the host is known and not answering: a host this page can't place says nothing.
  const answering = !(host._tag === "host" && !host.connected) && !AsyncResult.isFailure(result);
  const heldAt = kinHeldSince(result);
  return (
    <ConnectionsBody
      {...props}
      view={view}
      failed={AsyncResult.isFailure(result)}
      staleSince={view === null || answering || heldAt === null ? null : heldAt}
    />
  );
}

/** A row's state, said only when it isn't fine: problems are badges, Paused is quiet. */
function rowStatus(status: KinConnectionStatus) {
  if (status.tone === "ok") return null;
  return (
    <KinSettingsStatus tone={status.tone === "muted" ? "quiet" : status.tone}>
      {status.label}
    </KinSettingsStatus>
  );
}

const needsLook = (connection: KinConnection) => {
  const tone = kinConnectionStatus(connection).tone;
  return tone === "error" || tone === "attention" ? 0 : 1;
};

function ConnectionsBody(
  props: Target & {
    readonly view: KinConnectionsView | null;
    readonly failed: boolean;
    /** When Kin's computer last answered, while it isn't answering now. */
    readonly staleSince: number | null;
  },
) {
  const searchableSetting = useSearchableSetting();
  const { environmentId, orgId, view } = props;
  const stale = props.staleSince !== null;
  const reload = useAtomRefresh(kinClient.connections({ environmentId, input: { orgId } }));
  // A link into Settings can name the connection to open at, as a done suggestion does.
  const named = useLocation({ select: (location) => kinSettingsFindIn(location.searchStr) });
  // A settings search for mail rules or a sender list opens that list. As the address said on
  // arrival: the landing takes `at` away at the first scroll or click.
  const searched = useLocation({ select: (location) => kinSettingsAtIn(location.searchStr) });
  const [open, setOpen] = useState<Open | null>(() =>
    named !== ""
      ? { kind: "connection", id: named }
      : searched === "kin-mail-rules"
        ? { kind: "mailRules" }
        : searched === "kin-bank-senders"
          ? { kind: "bank" }
          : searched === "kin-bill-senders"
            ? { kind: "bills" }
            : null,
  );
  const [adding, setAdding] = useState<Adding | null>(null);
  const [allMail, setAllMail] = useState(false);
  const add = useAtomCommand(kinClient.connectionAdd, { reportFailure: false });
  const remove = useAtomCommand(kinClient.connectionRemove, { reportFailure: false });
  const signInStart = useAtomCommand(kinClient.connectionSignInStart, { reportFailure: false });
  const signInFinish = useAtomCommand(kinClient.connectionSignInFinish, { reportFailure: false });
  const setSignInClient = useAtomCommand(kinClient.connectionSetSignInClient, {
    reportFailure: false,
  });
  const actions = createKinConnectionActions({
    orgId,
    add: (input) => add({ environmentId, input }),
    remove: (input) => remove({ environmentId, input }),
    signInStart: (input) => signInStart({ environmentId, input }),
    signInFinish: (input) => signInFinish({ environmentId, input }),
    setSignInClient: (input) => setSignInClient({ environmentId, input }),
    refresh: reload,
  });
  const connections = view?.connections ?? [];
  const accounts = kinCompanyMail(connections);
  // Accounts needing a sign-in sort first, so a fold never hides one.
  const mailFold = kinFold(accounts, LIST.companyMailShown, allMail, {
    more: LIST.moreMail,
    fewer: LIST.fewerMail,
  });
  const stopped = kinMailNeedingSignIn(accounts);
  const others = connections.filter((connection) => !kinIsMailConnection(connection));
  const services = view?.services ?? [];
  const mailServices = kinAddableServices(services.filter(isMailService));
  const servicesToAdd = kinServicesToAdd(services, connections);

  const opened =
    open?.kind === "connection" || open?.kind === "rule"
      ? (connections.find((connection) => connection.connectionId === open.id) ?? null)
      : null;
  const back = () => setOpen({ kind: "list" });
  if (opened !== null && open?.kind === "rule") {
    const address = opened.accountLabel ?? opened.label;
    return (
      <KinSettingsSubpage
        title={RULES.pageTitle}
        backTo={open.fromAll ? RULES.allTitle : address}
        onBack={() =>
          setOpen(
            open.fromAll ? { kind: "mailRules" } : { kind: "connection", id: opened.connectionId },
          )
        }
      >
        <KinMailRulePage
          environmentId={environmentId}
          orgId={orgId}
          connectionId={opened.connectionId}
          ruleId={open.ruleId}
          removed={open.removed}
          mailbox={address}
          onGone={() =>
            setOpen(
              open.fromAll
                ? { kind: "mailRules" }
                : { kind: "connection", id: opened.connectionId },
            )
          }
        />
      </KinSettingsSubpage>
    );
  }
  if (opened !== null) {
    const address = opened.accountLabel ?? opened.label;
    return (
      <KinSettingsSubpage title={address} backTo={COPY.title} onBack={back}>
        <KinConnectionPage
          environmentId={environmentId}
          orgId={orgId}
          connection={opened}
          actions={actions}
          signInAddress={view?.signInAddress ?? ""}
          askSignIn={open?.kind === "connection" && open.signIn === true}
          onRemoved={back}
          onOpenRule={(ruleId, removed) =>
            setOpen({ kind: "rule", id: opened.connectionId, ruleId, removed, fromAll: false })
          }
        />
      </KinSettingsSubpage>
    );
  }
  if (open?.kind === "github")
    return (
      <KinSettingsSubpage title={COPY.github} backTo={COPY.title} onBack={back}>
        <KinGitHubPage environmentId={environmentId} orgId={orgId} />
      </KinSettingsSubpage>
    );
  if (open?.kind === "mailRules")
    return (
      <KinSettingsSubpage title={RULES.allTitle} backTo={COPY.title} onBack={back}>
        <KinSettingsPage purpose={RULES.allDescription}>
          <KinMailRulesBlock
            environmentId={environmentId}
            orgId={orgId}
            mailboxName={(connectionId) => {
              const found = connections.find((one) => one.connectionId === connectionId);
              return found === undefined ? RULES.goneMailbox : (found.accountLabel ?? found.label);
            }}
            onOpen={(ruleId, removed, connectionId) =>
              setOpen({ kind: "rule", id: connectionId, ruleId, removed, fromAll: true })
            }
          />
        </KinSettingsPage>
      </KinSettingsSubpage>
    );
  if (open?.kind === "bank")
    return (
      <KinSettingsSubpage title={BANK.title} backTo={COPY.title} onBack={back}>
        <KinSettingsPage>
          <KinBankSendersSection environmentId={environmentId} orgId={orgId} />
        </KinSettingsPage>
      </KinSettingsSubpage>
    );
  if (open?.kind === "bills")
    return (
      <KinSettingsSubpage title={BILLS.title} backTo={COPY.title} onBack={back}>
        <KinSettingsPage>
          <KinBillSendersSection environmentId={environmentId} orgId={orgId} />
        </KinSettingsPage>
      </KinSettingsSubpage>
    );

  const openRow = (connection: KinConnection, title: string, detail: string | undefined) => (
    <KinSettingsRow
      key={connection.connectionId}
      title={title}
      detail={detail}
      status={rowStatus(kinConnectionStatus(connection))}
      openLabel={`${MAIL.open}: ${title}`}
      onOpen={() => setOpen({ kind: "connection", id: connection.connectionId })}
    />
  );
  const firstStopped = stopped[0];

  return (
    <KinSettingsPage purpose={COPY.purpose}>
      {props.staleSince === null ? null : (
        <Alert>
          <AlertTitle>{LIST.stale(formatKinTime(new Date(props.staleSince)))}</AlertTitle>
          <AlertDescription>{LIST.staleDetail}</AlertDescription>
          <AlertAction>
            <Button size="sm" variant="outline" onClick={reload}>
              {KIN_RETRY}
            </Button>
          </AlertAction>
        </Alert>
      )}
      {firstStopped === undefined ? null : (
        <section aria-label={LIST.attention}>
          <Alert variant="error">
            <AlertTitle>
              {stopped.length === 1
                ? LIST.stopped(firstStopped.accountLabel ?? firstStopped.label)
                : LIST.stoppedSeveral(stopped.length)}
            </AlertTitle>
            <AlertDescription>
              {stopped.length === 1 ? LIST.stoppedDetail : LIST.stoppedSeveralDetail}
            </AlertDescription>
            {stopped.length === 1 ? (
              <AlertAction>
                <Button
                  size="sm"
                  disabled={stale}
                  onClick={() =>
                    setOpen({ kind: "connection", id: firstStopped.connectionId, signIn: true })
                  }
                >
                  {COPY.signInAgain}
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </section>
      )}
      <div className="flex flex-col gap-5">
        <KinMyMailbox environmentId={environmentId} orgId={orgId} title={LIST.ownMail} />
        <KinPeopleMailboxes
          environmentId={environmentId}
          orgId={orgId}
          mailboxes={view?.mailboxes ?? []}
        />
        <KinSettingsSection
          title={LIST.companyMail}
          description={accounts.length === 0 ? undefined : LIST.companyMailDetail}
          searchId={searchableSetting("kin-connections").id}
          action={
            mailServices.length === 0 ? undefined : (
              <Menu>
                <MenuTrigger render={<Button size="xs" variant="outline" disabled={stale} />}>
                  <PlusIcon />
                  {LIST.addCompanyMail}
                </MenuTrigger>
                <MenuPopup align="end">
                  {mailServices.map((service) => (
                    <MenuItem
                      key={service.service}
                      disabled={!service.available}
                      onClick={() =>
                        setAdding({ title: MAIL.addTitle(service.label), offered: [service] })
                      }
                    >
                      {service.available ? service.label : `${service.label} · ${COPY.soon}`}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            )
          }
        >
          {view === null ? (
            props.failed ? (
              <KinSettingsLoadFailed onRetry={reload}>{MAIL.loadFailed}</KinSettingsLoadFailed>
            ) : (
              <KinSettingsLoading rows={3} />
            )
          ) : accounts.length === 0 ? (
            <KinSettingsEmpty>{MAIL.empty}</KinSettingsEmpty>
          ) : (
            mailFold.rows.map((account) => {
              const address = account.accountLabel ?? account.label;
              const label =
                account.label === address || account.label === kinConnectionProvider(account)
                  ? null
                  : account.label;
              return (
                <KinSettingsRow
                  key={account.connectionId}
                  title={address}
                  detail={[label, kinConnectionProvider(account)]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  status={rowStatus(kinConnectionStatus(account))}
                  openLabel={`${MAIL.open}: ${address}`}
                  onOpen={() => setOpen({ kind: "connection", id: account.connectionId })}
                />
              );
            })
          )}
          {view === null || mailFold.toggle === null ? null : (
            <KinSettingsShowAll label={mailFold.toggle} onShow={() => setAllMail(!allMail)} />
          )}
        </KinSettingsSection>
        <MailWorkSection
          environmentId={environmentId}
          orgId={orgId}
          onOpen={(kind) => setOpen({ kind })}
        />
      </div>
      <KinGitHubConnect
        environmentId={environmentId}
        orgId={orgId}
        onOpen={() => setOpen({ kind: "github" })}
      />
      <KinSocialConnect environmentId={environmentId} orgId={orgId} />
      <KinPicturesConnect environmentId={environmentId} orgId={orgId} />
      {view === null ? null : (
        <KinSettingsSection
          title={MAIL.otherServices}
          action={
            servicesToAdd.length === 0 ? undefined : (
              <Button
                size="xs"
                variant="outline"
                disabled={stale}
                onClick={() => setAdding({ title: MAIL.addServiceTitle, offered: servicesToAdd })}
              >
                <PlusIcon />
                {MAIL.addService}
              </Button>
            )
          }
        >
          {others.length === 0 ? (
            <KinSettingsEmpty>{MAIL.otherServicesEmpty}</KinSettingsEmpty>
          ) : (
            others
              .toSorted((a, b) => needsLook(a) - needsLook(b) || a.label.localeCompare(b.label))
              .map((connection) =>
                openRow(connection, connection.label, kinConnectionProvider(connection)),
              )
          )}
        </KinSettingsSection>
      )}
      <KinVisualHosts environmentId={environmentId} orgId={orgId} />
      {adding !== null && view !== null ? (
        <AddDialog
          title={adding.title}
          offered={adding.offered}
          services={view.services}
          signInAddress={view.signInAddress}
          actions={actions}
          onClose={() => setAdding(null)}
          onAdded={(id) => {
            setAdding(null);
            setOpen({ kind: "connection", id });
          }}
        />
      ) : null}
    </KinSettingsPage>
  );
}

/**
 * Mail rules, bank alert addresses and billing senders, one row each with what it means and how
 * many wait for an answer. Each shows to whoever its own list shows to, and opens that list.
 */
function MailWorkSection(
  props: Target & { readonly onOpen: (kind: "mailRules" | "bank" | "bills") => void },
) {
  const { environmentId, orgId } = props;
  const rulesPermission = useAtomValue(kinClient.mailRulesList.permissionStateAtom(environmentId));
  const bankPermission = useAtomValue(kinClient.bankSendersList.permissionStateAtom(environmentId));
  const billPermission = useAtomValue(kinClient.billSendersList.permissionStateAtom(environmentId));
  const rules = kinMailRulesRead(
    rulesPermission,
    useAtomValue(
      rulesPermission === "granted"
        ? kinClient.mailRules({ environmentId, input: { orgId } })
        : KIN_MAIL_RULES_IDLE,
    ),
  );
  const bank = useKinBankSenders(props, bankPermission === "granted").state;
  const bills = useKinBillSenders(props, billPermission === "granted").state;
  const rows = [
    {
      kind: "mailRules" as const,
      shown: rules._tag !== "absent",
      title: RULES.allTitle,
      detail: LIST.mailRulesDetail,
      waiting: kinWaitingCount(
        rules._tag === "ready" ? rules.rules : rules._tag === "empty" ? [] : null,
        (rule) => rule.state === "proposed",
      ),
    },
    {
      kind: "bank" as const,
      shown: bankPermission !== "refused" && bank._tag !== "refused",
      title: BANK.title,
      detail: LIST.bankDetail,
      waiting: kinWaitingCount(
        bank._tag === "ready" ? bank.value.rows : null,
        (row) => row.state === "waiting",
      ),
    },
    {
      kind: "bills" as const,
      shown: billPermission !== "refused" && bills._tag !== "refused",
      title: BILLS.title,
      detail: LIST.billsDetail,
      waiting: kinWaitingCount(
        bills._tag === "ready" ? bills.value.rows : null,
        (row) => row.state === "waiting",
      ),
    },
  ].filter((row) => row.shown);
  if (rows.length === 0) return null;
  return (
    <KinSettingsSection title={LIST.mailWork}>
      {rows.map((row) => (
        <KinSettingsRow
          key={row.kind}
          title={row.title}
          detail={row.detail}
          status={
            row.waiting === null || row.waiting === 0 ? null : (
              <KinSettingsStatus tone="attention">{LIST.waiting(row.waiting)}</KinSettingsStatus>
            )
          }
          openLabel={`${MAIL.open}: ${row.title}`}
          onOpen={() => props.onOpen(row.kind)}
        />
      ))}
    </KinSettingsSection>
  );
}

type Waiting = { readonly host: string; readonly url: string; readonly opened: boolean };

function AddDialog(props: {
  readonly title: string;
  /** The services offered: one (Google) skips the choice; the full list for Other services. */
  readonly offered: ReadonlyArray<KinConnectionService>;
  readonly services: ReadonlyArray<KinConnectionService>;
  readonly signInAddress: string;
  readonly actions: ReturnType<typeof createKinConnectionActions>;
  readonly onClose: () => void;
  readonly onAdded: (id: KinConnectionId) => void;
}) {
  const services = kinAddableServices(props.offered);
  const first = services.find((entry) => entry.available)?.service ?? "custom";
  const [draft, setDraft] = useState<KinConnectionDraft>(() => kinConnectionDraft(first));
  // With a list to pick from, nothing is picked for the person.
  const [chosen, setChosen] = useState(services.length === 1);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [changingClient, setChangingClient] = useState(false);
  const [ownClient, setOwnClient] = useState(false);
  const discard = useKinFormDiscard(kinConnectionDraftTyped(draft), props.onClose);
  const ids = {
    clientId: useId(),
    clientSecret: useId(),
    service: useId(),
    name: useId(),
    url: useId(),
    key: useId(),
    org: useId(),
    secretUrl: useId(),
  };
  const service = services.find((entry) => entry.service === draft.service);
  const custom = draft.service === "custom";
  const signIn = service?.connect === "sign_in";
  const ownerClient =
    service !== undefined && kinIsOwnerClientService(service.service) ? service.service : null;
  const setup = signIn && !ownClient && (service?.needsSetup === true || changingClient);
  const accountClient =
    signIn && ownerClient !== null ? KIN_OWNER_CLIENT_SETUP[ownerClient].accountClient : null;

  const submit = async () => {
    if (busy || setup) return;
    setBusy(true);
    setProblem(null);
    if (signIn) {
      const popup = openSignInWindow();
      const started = await props.actions.signInNew(draft, props.services, "web");
      setBusy(false);
      if (!started.ok) {
        popup?.close();
        return setProblem(started.problem);
      }
      if (popup !== null) popup.location.href = started.value.authorizationUrl;
      setWaiting({
        host: started.value.host,
        url: started.value.authorizationUrl,
        opened: popup !== null,
      });
      return;
    }
    const outcome = await props.actions.add(draft, props.services);
    setBusy(false);
    if (outcome.ok) props.onAdded(outcome.value);
    else setProblem(outcome.problem);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) discard.close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{props.title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                {services.length === 1 ? null : (
                  <>
                    <Label htmlFor={ids.service}>{COPY.serviceLabel}</Label>
                    <Select
                      items={services.map((entry) => ({
                        value: entry.service,
                        label: entry.label,
                      }))}
                      value={chosen ? draft.service : null}
                      onValueChange={(value) => {
                        const picked = services.find((entry) => entry.service === value);
                        if (picked === undefined || !picked.available) return;
                        setChosen(true);
                        setProblem(null);
                        setWaiting(null);
                        setChangingClient(false);
                        setOwnClient(false);
                        setDraft({ ...kinConnectionDraft(picked.service), key: draft.key });
                      }}
                    >
                      <SelectTrigger id={ids.service} aria-label={COPY.serviceLabel}>
                        <SelectValue placeholder={COPY.chooseService} />
                      </SelectTrigger>
                      <SelectPopup>
                        {services.map((entry) => (
                          <SelectItem
                            key={entry.service}
                            value={entry.service}
                            disabled={!entry.available}
                          >
                            {kinServiceNote(entry) === undefined
                              ? entry.label
                              : `${entry.label} · ${kinServiceNote(entry)}`}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </>
                )}
                {!chosen || service?.setup == null ? null : (
                  <p className="text-xs text-muted-foreground">{service.setup}</p>
                )}
                {signIn && !setup && waiting === null && service !== undefined ? (
                  <p className="text-xs text-muted-foreground">
                    {COPY.signInOpens(
                      ownerClient === null
                        ? service.label
                        : KIN_OWNER_CLIENT_SETUP[ownerClient].host,
                    )}
                  </p>
                ) : null}
              </div>
              {!chosen ? null : custom ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={ids.url}>{COPY.urlLabel}</Label>
                  <Input
                    id={ids.url}
                    value={draft.url}
                    placeholder={COPY.urlPlaceholder}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(event) => setDraft({ ...draft, url: event.target.value })}
                  />
                </div>
              ) : null}
              {/* A named service's name only repeated it; a server of your own needs one. */}
              {chosen && custom ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={ids.name}>{COPY.nameLabel}</Label>
                  <Input
                    id={ids.name}
                    value={draft.label}
                    maxLength={80}
                    placeholder={COPY.namePlaceholder}
                    autoComplete="off"
                    onChange={(event) => setDraft({ ...draft, label: event.target.value })}
                  />
                </div>
              ) : null}
              {!chosen || signIn ? null : (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={ids.key}>{COPY.keyLabel}</Label>
                  <Input
                    id={ids.key}
                    type="password"
                    value={draft.key}
                    placeholder={COPY.keyPlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setDraft({ ...draft, key: event.target.value })}
                  />
                  <p className="text-xs text-muted-foreground">
                    {custom ? `${COPY.keyOptional} ${COPY.keyHint}` : COPY.keyHint}
                  </p>
                </div>
              )}
              {service?.fields.includes("org") === true ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={ids.org}>{COPY.orgLabel}</Label>
                  <Input
                    id={ids.org}
                    value={draft.org}
                    placeholder={COPY.orgPlaceholder}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(event) => setDraft({ ...draft, org: event.target.value })}
                  />
                </div>
              ) : null}
              {service?.fields.includes("secretUrl") === true ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={ids.secretUrl}>{COPY.secretUrlLabel}</Label>
                  <Input
                    id={ids.secretUrl}
                    type="password"
                    value={draft.secretUrl}
                    placeholder={COPY.secretUrlPlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setDraft({ ...draft, secretUrl: event.target.value })}
                  />
                  <p className="text-xs text-muted-foreground">{COPY.secretUrlHint}</p>
                </div>
              ) : null}
              {setup && ownerClient !== null ? (
                <OwnerClientSetup
                  key={ownerClient}
                  service={ownerClient}
                  signInAddress={props.signInAddress}
                  disabled={busy}
                  onSave={async (clientId, clientSecret) => {
                    const saved = await props.actions.setOwnerClient(
                      ownerClient,
                      clientId,
                      clientSecret,
                    );
                    if (!saved.ok) return saved.problem;
                    setChangingClient(false);
                    return null;
                  }}
                />
              ) : signIn && ownerClient !== null && !ownClient ? (
                <div className="flex flex-wrap gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setChangingClient(true)}
                  >
                    {KIN_OWNER_CLIENT_SETUP[ownerClient].changeClient}
                  </Button>
                  {accountClient === null ? null : (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setOwnClient(true)}
                    >
                      {accountClient.label}
                    </Button>
                  )}
                </div>
              ) : null}
              {accountClient !== null && ownerClient !== null && ownClient ? (
                <fieldset className="flex flex-col gap-3 rounded-md border border-border p-3">
                  <legend className="px-1 text-xs font-medium text-foreground">
                    {accountClient.label}
                  </legend>
                  <p className="text-xs text-muted-foreground">{accountClient.detail}</p>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={ids.clientId}>
                      {KIN_OWNER_CLIENT_SETUP[ownerClient].clientIdLabel}
                    </Label>
                    <Input
                      id={ids.clientId}
                      value={draft.clientId}
                      placeholder={KIN_OWNER_CLIENT_SETUP[ownerClient].clientIdPlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setDraft({ ...draft, clientId: event.target.value })}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={ids.clientSecret}>
                      {KIN_OWNER_CLIENT_SETUP[ownerClient].secretLabel}
                    </Label>
                    <Input
                      id={ids.clientSecret}
                      type="password"
                      value={draft.clientSecret}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setDraft({ ...draft, clientSecret: event.target.value })}
                    />
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="self-start"
                    onClick={() => {
                      setOwnClient(false);
                      setDraft({ ...draft, clientId: "", clientSecret: "" });
                    }}
                  >
                    {COPY.usualClient}
                  </Button>
                </fieldset>
              ) : null}
              {waiting === null ? null : (
                <SignInWaiting
                  host={waiting.host}
                  authorizationUrl={waiting.url}
                  signInAddress={props.signInAddress}
                  opened={waiting.opened}
                  onFinish={async (response) => {
                    const done = await props.actions.signInFinish(response);
                    if (!done.ok) return done.problem;
                    props.onAdded(done.value);
                    return null;
                  }}
                />
              )}
              {problem === null ? null : (
                <Alert variant="error">
                  <AlertDescription>{problem}</AlertDescription>
                </Alert>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={discard.close}>
              {KIN_SETTINGS_COPY.cancel}
            </Button>
            {setup || waiting !== null ? null : (
              <Button
                type="submit"
                disabled={busy || !chosen || (!signIn && !custom && draft.key.trim() === "")}
                aria-busy={busy}
              >
                {busy ? COPY.connecting : signIn ? COPY.signIn : COPY.connect}
              </Button>
            )}
          </DialogFooter>
        </form>
        {discard.ask}
      </DialogPopup>
    </Dialog>
  );
}
