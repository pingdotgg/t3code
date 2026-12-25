import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import {
  type LinkedPrompt,
  promptLinkAppPath,
  promptLinkDeepLink,
  promptLinkRepositoryName,
} from "@t3tools/shared/promptLinks";
import { parseThreadLinkPrompt } from "@t3tools/shared/promptLinksCopy";
import { useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";

import { DESKTOP_DOWNLOAD_URL } from "~/branding";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { isHostedStaticApp } from "~/hostedPairing";
import { useEnvironments } from "~/state/environments";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { useRawLocationHref } from "./useRawLocationSearch";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

const OPENER_STORAGE_KEY = "t3code:prompt-link-opener";
const Opener = Schema.NullOr(Schema.Literals(["app", "browser"]));
type Opener = typeof Opener.Type;

// A reload, a tab the browser discarded, and Back all return to the same history entry, while
// following the link again creates a new one. Only the new visit should launch the app.
const launchedStorageKey = (historyEntryKey: string) =>
  `t3code:prompt-link-launched:${historyEntryKey}`;

function wasLaunched(historyEntryKey: string | undefined): boolean {
  if (!historyEntryKey) return false;
  try {
    return sessionStorage.getItem(launchedStorageKey(historyEntryKey)) !== null;
  } catch {
    return false;
  }
}

function markLaunched(historyEntryKey: string | undefined) {
  if (!historyEntryKey) return;
  try {
    sessionStorage.setItem(launchedStorageKey(historyEntryKey), "1");
  } catch {}
}

interface LinkSummary {
  readonly title: string;
  readonly description: string;
  readonly prompt: LinkedPrompt | null;
  readonly details: ReadonlyArray<string>;
}

function summarize(
  appPath: string,
  resolve: MessageResolver,
  locale: string | undefined,
): { ok: true; value: LinkSummary } | { ok: false; error: string } {
  const PROMPT_HEADER = {
    title: resolve(msg("Open this prompt")),
    description: resolve(msg("It opens as a draft. Nothing runs until you press Send.")),
  };
  const url = new URL(appPath, window.location.origin);
  if (url.pathname !== "/new") {
    const prompt = parseThreadLinkPrompt(url.search, resolve, { locale });
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      value:
        prompt.value === null
          ? {
              title: resolve(msg("Open this thread")),
              description: resolve(
                msg("It opens in T3 Code if you're connected to the machine it runs on."),
              ),
              prompt: null,
              details: [],
            }
          : {
              ...PROMPT_HEADER,
              prompt: prompt.value,
              details: [resolve(msg("Opens one of your threads."))],
            },
    };
  }
  const link = parseNewThreadLink(url.search, resolve, { locale });
  if (!link.ok) return link;
  if (link.value.kind === "pull-request") {
    const { repository, number } = link.value.pullRequest;
    return {
      ok: true,
      value: {
        ...PROMPT_HEADER,
        prompt: link.value.prompt,
        details: [
          resolve(
            msg`Pull request ${{ pullRequest: `${promptLinkRepositoryName(repository)}#${number}` }}`,
          ),
        ],
      },
    };
  }
  const { repository, provider, model } = link.value;
  return {
    ok: true,
    value: {
      ...PROMPT_HEADER,
      prompt: link.value.prompt,
      details: [
        repository
          ? resolve(msg`Repository ${{ repository: promptLinkRepositoryName(repository) }}`)
          : resolve(msg("No project")),
        ...(provider
          ? [resolve(msg`Model ${{ model: model ? `${provider} ${model}` : provider }}`)]
          : []),
      ],
    },
  };
}

function CloseTabNotice() {
  const [closeRequested, setCloseRequested] = useState(false);
  // Chrome lets a script close a tab opened from a link along with its earlier pages, and browsers
  // may refuse to close any other tab, so the button is offered once and only without history.
  const canClose = window.history.length === 1 && !closeRequested;
  return (
    <div className="mt-4 flex min-h-8 items-center justify-between gap-2 text-sm text-muted-foreground">
      <T>If T3 Code opened, you can close this tab.</T>
      {canClose ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            window.close();
            setCloseRequested(true);
          }}
        >
          <T>Close tab</T>
        </Button>
      ) : null}
    </div>
  );
}

export function useHostedPromptLinkLanding(enabled: boolean): ReactNode | null {
  const href = useRawLocationHref();
  const { environments, isReady } = useEnvironments();
  const [opener, setOpener] = useLocalStorage(OPENER_STORAGE_KEY, null, Opener);
  const [continued, setContinued] = useState(false);
  const appPath =
    enabled && isHostedStaticApp()
      ? promptLinkAppPath(new URL(href, window.location.origin).href, window.location.origin)
      : null;
  // Continue here holds until the link leaves the URL: the /threads/ redirect re-encodes it.
  if (appPath === null && continued) setContinued(false);
  if (appPath === null || continued) return null;
  const canContinue = isReady && environments.length > 0;
  if (opener === "browser") {
    if (canContinue) return null;
    if (!isReady) return <></>;
  }
  return (
    <HostedPromptLinkLanding
      appPath={appPath}
      canContinue={canContinue}
      opener={opener}
      onOpenerChange={setOpener}
      onContinue={() => setContinued(true)}
    />
  );
}

function HostedPromptLinkLanding({
  appPath,
  canContinue,
  opener,
  onOpenerChange,
  onContinue,
}: {
  readonly appPath: string;
  readonly canContinue: boolean;
  readonly opener: Opener;
  readonly onOpenerChange: (opener: Opener) => void;
  readonly onContinue: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const summary = summarize(appPath, m, locale);
  const historyEntryKey = useRouter().history.location.state.__TSR_key;
  // Only a choice remembered before this page opened launches the app; remembering it here must not.
  const [openOnLoad] = useState(() => opener === "app" && !wasLaunched(historyEntryKey));
  const [lastChoice, setLastChoice] = useState(opener);
  const [rememberNextChoice, setRememberNextChoice] = useState(false);
  const remember = opener !== null || rememberNextChoice;
  const deepLink = promptLinkDeepLink(appPath);
  const onPhone = /android|iphone|ipad/i.test(navigator.userAgent);
  const autoOpenedRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redirects window.location to the app deep link once when the user chose to always open in the app
  useEffect(() => {
    if (!openOnLoad || !summary.ok || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    markLaunched(historyEntryKey);
    window.location.href = deepLink;
  }, [deepLink, historyEntryKey, openOnLoad, summary.ok]);

  const choose = (choice: "app" | "browser") => {
    setLastChoice(choice);
    if (choice === "app") markLaunched(historyEntryKey);
    if (remember) onOpenerChange(choice);
  };

  if (!summary.ok) {
    return (
      <StandalonePage>
        <StandalonePageHeader title={gt`Could not open the link`} description={summary.error} />
      </StandalonePage>
    );
  }

  const { title, description, prompt, details } = summary.value;
  return (
    <StandalonePage>
      <StandalonePageHeader title={title} description={description} />
      {prompt !== null && prompt.hiddenCharacters > 0 ? (
        <Alert className="mt-5" variant="error">
          <AlertTitle>
            <T>This prompt had hidden characters, it may be malicious</T>
          </AlertTitle>
          <AlertDescription>
            {gt`${plural(
              { count: prompt.hiddenCharacters },
              {
                one: part`T3 Code removed ${{ count: prompt.hiddenCharacters }} hidden character. Read the prompt before you send it.`,
                other: part`T3 Code removed ${{ count: prompt.hiddenCharacters }} hidden characters. Read the prompt before you send it.`,
              },
            )}`}
          </AlertDescription>
        </Alert>
      ) : null}
      {prompt !== null ? (
        <pre className="mt-5 max-h-72 overflow-auto rounded-lg border border-border bg-background p-3 text-sm whitespace-pre-wrap">
          {prompt.text}
        </pre>
      ) : null}
      {details.length > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">{details.join(" · ")}</p>
      ) : null}
      <div className="mt-6 flex flex-wrap gap-2">
        <Button render={<a href={deepLink} />} onClick={() => choose("app")}>
          {onPhone ? gt`Open in app` : gt`Open in desktop app`}
        </Button>
        {canContinue ? (
          <Button
            variant="outline"
            onClick={() => {
              choose("browser");
              onContinue();
            }}
          >
            <T>Continue here</T>
          </Button>
        ) : null}
        <Button variant="ghost" render={<a href={DESKTOP_DOWNLOAD_URL} />}>
          <T>Get T3 Code</T>
        </Button>
      </div>
      <label className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox
          checked={remember}
          onCheckedChange={(checked) => {
            setRememberNextChoice(checked);
            onOpenerChange(checked ? lastChoice : null);
          }}
        />
        <T>Remember my choice</T>
      </label>
      {opener === "app" && !onPhone ? <CloseTabNotice /> : null}
    </StandalonePage>
  );
}
