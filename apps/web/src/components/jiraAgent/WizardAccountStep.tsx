import type {
  EnvironmentId,
  IssueTrackerAccountId,
  JiraAgentAccountOption,
  JiraAgentStatus,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { jiraAgentEnvironment } from "../../state/jiraAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import {
  Field,
  findJiraAgentAccount,
  jiraAgentFailureText,
  type JiraAgentAccountRef,
} from "./jiraAgentShared";
import { useJiraAgentWizardStore } from "./jiraAgentWizardStore";

type OptionsState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly accounts: ReadonlyArray<JiraAgentAccountOption> }
  | { readonly kind: "failed"; readonly message: string };

// RadioGroup values are strings; the tracker's first account has no id.
const FIRST_ACCOUNT = "__first__";
const toValue = (ref: JiraAgentAccountRef) => ref ?? FIRST_ACCOUNT;
const fromValue = (value: string): JiraAgentAccountRef =>
  value === FIRST_ACCOUNT ? null : (value as IssueTrackerAccountId);

export function WizardAccountStep({
  environmentId,
  status,
  accountRef,
  onSelected,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
  readonly accountRef: JiraAgentAccountRef | undefined;
  readonly onSelected: (ref: JiraAgentAccountRef) => void;
}) {
  const gt = useGT();
  const listAccounts = useAtomCommand(jiraAgentEnvironment.listAccounts, { reportFailure: false });
  const selectAccount = useAtomCommand(jiraAgentEnvironment.selectAccount, {
    reportFailure: false,
  });
  const reconnect = useAtomCommand(jiraAgentEnvironment.reconnect, { reportFailure: false });
  const closeWizard = useJiraAgentWizardStore((state) => state.closeWizard);
  const [options, setOptions] = useState<OptionsState>({ kind: "loading" });
  const [botOnly, setBotOnly] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the saved Jira accounts from the host, an external fetch.
  useEffect(() => {
    let cancelled = false;
    void listAccounts({ environmentId, input: {} }).then((result) => {
      if (cancelled) return;
      setOptions(
        result._tag === "Success"
          ? { kind: "ready", accounts: result.value.accounts }
          : { kind: "failed", message: jiraAgentFailureText(result, "") },
      );
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `listAccounts` is a new closure each render; the environment is the real input.
  }, [environmentId]);

  const accounts = options.kind === "ready" ? options.accounts : [];
  const usable = accounts.filter((account) => account.hasCredential);
  // `null` is the tracker's first account, so only `undefined` falls back.
  const chosenRef = accountRef === undefined ? usable[0]?.accountId : accountRef;
  const chosenOption = accounts.find((account) => account.accountId === chosenRef);
  const existing = chosenRef === undefined ? undefined : findJiraAgentAccount(status, chosenRef);
  const effectiveBotOnly = botOnly ?? existing?.botOnly ?? null;

  const save = async () => {
    if (chosenRef === undefined || effectiveBotOnly === null) return;
    setBusy(true);
    setFailure(null);
    const result = await selectAccount({
      environmentId,
      input: { accountId: chosenRef, botOnly: effectiveBotOnly },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(jiraAgentFailureText(result, gt`Could not use this account.`));
      return;
    }
    onSelected(chosenRef);
  };

  const doReconnect = async () => {
    if (chosenRef === undefined) return;
    setBusy(true);
    setFailure(null);
    const result = await reconnect({ environmentId, input: { accountId: chosenRef } });
    setBusy(false);
    if (result._tag !== "Success")
      setFailure(jiraAgentFailureText(result, gt`Could not reconnect the account.`));
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          J4 acts in Jira as one of the Jira accounts saved under Issue trackers. Pick the account
          it should use.
        </T>
      </p>
      {options.kind === "loading" ? <Skeleton className="h-16 w-full" /> : null}
      {options.kind === "failed" ? (
        <p className="text-xs text-destructive">
          {options.message || gt`Could not load the Jira accounts.`}
        </p>
      ) : null}
      {options.kind === "ready" && usable.length === 0 ? (
        <div className="space-y-2 rounded-xl border border-border/60 p-3">
          <p>
            <T>No Jira account with a saved API token yet.</T>
          </p>
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/settings/source-control" onClick={closeWizard} />}
          >
            <T>Add an account in Issue trackers</T>
          </Button>
        </div>
      ) : null}
      {usable.length > 0 ? (
        <RadioGroup
          value={chosenRef === undefined ? "" : toValue(chosenRef)}
          // The wizard's later steps follow the pick; an account not set up yet keeps Next off.
          onValueChange={(value) => {
            setBotOnly(null);
            onSelected(fromValue(String(value)));
          }}
          aria-label={gt`Jira account`}
        >
          {usable.map((account) => (
            <label
              key={toValue(account.accountId)}
              className="flex cursor-pointer items-center gap-3 rounded-lg border border-border/60 px-3 py-2"
            >
              <Radio value={toValue(account.accountId)} />
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{account.displayName}</span>
                <span className="text-muted-foreground"> · {account.site}</span>
              </span>
              {account.selected ? (
                <Badge variant="success" size="sm">
                  <T>Set up</T>
                </Badge>
              ) : null}
            </label>
          ))}
        </RadioGroup>
      ) : null}
      {chosenOption ? (
        <Field label={gt`Is this account only used by J4?`}>
          <RadioGroup
            value={effectiveBotOnly === null ? "" : effectiveBotOnly ? "yes" : "no"}
            onValueChange={(value) => setBotOnly(value === "yes")}
            aria-label={gt`Is this account only used by J4?`}
          >
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border/60 px-3 py-2">
              <Radio value="yes" className="mt-0.5" />
              <span className="space-y-0.5">
                <span className="block font-medium">
                  <T>Yes, a dedicated bot account</T>
                </span>
                <span className="block text-xs text-muted-foreground">
                  <T>
                    Assigning an issue to it, @mentioning it, the labels j4, j4:chat and
                    j4:pipeline/name, and comments starting with /j4 start work.
                  </T>
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border/60 px-3 py-2">
              <Radio value="no" className="mt-0.5" />
              <span className="space-y-0.5">
                <span className="block font-medium">
                  <T>No, a person also uses it</T>
                </span>
                <span className="block text-xs text-muted-foreground">
                  <T>
                    Only the labels and comments starting with /j4 start work. Assignment and
                    @mentions are ignored, because they also happen without meaning J4.
                  </T>
                </span>
              </span>
            </label>
          </RadioGroup>
        </Field>
      ) : null}
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {chosenOption ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy || effectiveBotOnly === null}
            onClick={() => void save()}
          >
            {busy ? <Spinner className="size-3.5" /> : null}
            {existing ? gt`Save` : gt`Use this account`}
          </Button>
          {existing?.status === "needs-reconnect" ? (
            <>
              <Badge variant="warning" size="sm">
                <T>Needs reconnect</T>
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void doReconnect()}
              >
                <T>Reconnect</T>
              </Button>
              <span className="text-xs text-muted-foreground">
                <T>Save a fresh API token under Issue trackers first.</T>
              </span>
            </>
          ) : existing ? (
            <Badge variant="success" size="sm">
              <T>Connected</T>
            </Badge>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
