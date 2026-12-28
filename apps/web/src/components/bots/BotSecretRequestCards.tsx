import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { botSecretRequestFailure, botSecretRequestsFor } from "@t3tools/client-runtime/state/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { BotSecretRequestError, type BotSecretRequest } from "@t3tools/contracts/botLifecycle";
import { type BotId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { KeyRoundIcon, ShieldCheckIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useClientSettings } from "~/hooks/useSettings";
import { botsEnvironment } from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatShortTimestamp } from "~/timestampFormat";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const MAX_SECRET_LENGTH = 16_384;
const isRefusal = Schema.is(BotSecretRequestError);
const NO_ACTIVITY = Atom.make<string | null>(null);

/**
 * Changes when the bot chat gets a new item or its run ends. A request is made by a tool call in
 * the middle of a run, and the quiet shell holds still until the run ends, so this reads the live
 * shell and keeps only those two fields.
 */
const chatActivityAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = key.split("\u0000") as [EnvironmentId, ThreadId];
  const ref = scopeThreadRef(environmentId, threadId);
  return Atom.make((get) => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    return shell === null ? null : `${shell.source.itemCount}:${shell.source.activeRunId ?? ""}`;
  });
});

/**
 * The bot's pending secret requests as cards. With `threadId`, only that chat's (and any that
 * don't say which chat asked); without it, all of the bot's. The value goes only to
 * `bots.secretRequestAnswer`, never to chat or the composer. `composer` draws them as a drawer
 * out of the prompt input; render it beside the composer's form, as each card is a form.
 */
export function BotSecretRequestCards({
  environmentId,
  botId,
  threadId,
  className,
  placement = "list",
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly threadId?: ThreadId | undefined;
  readonly className?: string;
  readonly placement?: "list" | "composer";
}) {
  const query = useEnvironmentQuery(botsEnvironment.secretRequests({ environmentId, input: {} }));
  const { refresh } = query;
  const activity = useAtomValue(
    threadId === undefined ? NO_ACTIVITY : chatActivityAtom(`${environmentId}\u0000${threadId}`),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches when the bot chat changes, which is when a bot asks; secret requests have no live feed.
  useEffect(() => {
    if (activity !== null) refresh();
  }, [activity, refresh]);
  const requests = botSecretRequestsFor(
    query.data?.requests ?? [],
    threadId === undefined ? { botId } : { botId, threadId },
  );
  if (requests.length === 0) return null;
  const cards = requests.map((request) => (
    <BotSecretRequestCard
      key={request.requestId}
      environmentId={environmentId}
      request={request}
      attached={placement === "composer"}
    />
  ));
  if (placement === "list") return <div className={className}>{cards}</div>;
  return (
    <ComposerBanner.Dock className={className}>
      <ComposerBanner.Column>
        <ComposerBanner.Attachment>
          <ComposerBanner.Root variant="info" density="spacious">
            <div className="flex max-h-80 flex-col divide-y divide-border overflow-y-auto">
              {cards}
            </div>
          </ComposerBanner.Root>
        </ComposerBanner.Attachment>
      </ComposerBanner.Column>
    </ComposerBanner.Dock>
  );
}

function BotSecretRequestCard({
  environmentId,
  request,
  attached,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: BotSecretRequest;
  /** In the composer's drawer, which draws the surface. */
  readonly attached: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const inputId = useId();
  const noteId = useId();
  const errorId = useId();
  const canAnswer = useAtomValue(botsEnvironment.answerSecretRequest.permissionAtom(environmentId));
  const canCancel = useAtomValue(botsEnvironment.cancelSecretRequest.permissionAtom(environmentId));
  // The failure cause holds the request, and with it the value; keep it out of the console.
  const answer = useAtomCommand(botsEnvironment.answerSecretRequest, {
    label: "answer bot secret request",
    reportFailure: false,
    reportDefect: false,
  });
  const cancel = useAtomCommand(botsEnvironment.cancelSecretRequest, {
    label: "cancel bot secret request",
    reportFailure: false,
  });
  const expired = useDeadlinePassed(Date.parse(request.expiresAt));
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  // Hides the card as soon as it is answered, before the refreshed list arrives.
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and click can both submit before a render.
  const inFlight = useRef(false);
  if (done || expired) return null;

  const botName = request.accessRecipients[0]?.label ?? gt`This bot`;
  const recipients = request.accessRecipients.map((recipient) => recipient.label).join(", ");
  const trimmed = value.trim();
  const canSave = canAnswer && trimmed.length > 0 && trimmed.length <= MAX_SECRET_LENGTH;

  const settle = async (run: () => ReturnType<typeof answer | typeof cancel>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    // A password field that leaves the page with text in it can offer to save a login, so the
    // card empties before it closes; a failure that can be retried puts the value back.
    const typed = value;
    setValue("");
    const result = await run().finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
    if (result._tag === "Success") {
      setDone(true);
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setValue(typed);
      return;
    }
    const failure = squashAtomCommandFailure(result);
    if (!isRefusal(failure)) setValue(typed);
    setError(botSecretRequestFailure(failure, messages));
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    void settle(() =>
      answer({ environmentId, input: { requestId: request.requestId, value: trimmed } }),
    );
  };

  return (
    <form
      className={
        attached
          ? "flex min-w-0 flex-col gap-3 py-3 text-sm first:pt-0 last:pb-0"
          : "flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3 text-sm"
      }
      aria-label={gt`Secret request from ${{ name: botName }}`}
      autoComplete="off"
      onSubmit={onSubmit}
    >
      <div className="flex items-start gap-2">
        <KeyRoundIcon className="mt-0.5 size-4 shrink-0 text-icon-muted" aria-hidden />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <label htmlFor={inputId} className="font-medium">
            <T>
              <Var>{request.serviceTitle}</Var> needs a secret
            </T>
          </label>
          <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{request.keyName}</p>
          <p className="text-xs text-muted-foreground">
            <T>
              Sent only to{" "}
              <span className="font-mono wrap-anywhere">
                <Var>{request.approvedHost}</Var>
              </span>
              , for <Var>{recipients}</Var>. Expires at{" "}
              <Var>{formatShortTimestamp(request.expiresAt, timestampFormat, locale)}</Var>.
            </T>
          </p>
        </div>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={inputId}
          // A CSS-masked text field still exposes its value to screen readers.
          type="password"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          className="min-w-0 flex-1"
          placeholder={gt`Paste the secret`}
          value={value}
          disabled={busy || !canAnswer}
          aria-invalid={error !== null || undefined}
          aria-describedby={error !== null ? `${noteId} ${errorId}` : noteId}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
        <Button type="submit" size="sm" disabled={busy || !canSave}>
          <T>Save</T>
        </Button>
      </div>
      {error !== null ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p
          id={noteId}
          className="flex min-w-0 grow basis-52 items-center gap-1.5 text-xs text-muted-foreground"
        >
          <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
          {canAnswer ? (
            <T>Stored securely and never shown in chat.</T>
          ) : (
            <T>You need permission to change settings here to give this secret.</T>
          )}
        </p>
        {canCancel ? (
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() =>
              void settle(() => cancel({ environmentId, input: { requestId: request.requestId } }))
            }
          >
            <T>Cancel</T>
          </Button>
        ) : null}
      </div>
    </form>
  );
}
