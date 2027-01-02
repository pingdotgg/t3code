import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import {
  type LinkedPrompt,
  promptLinkDeepLink,
  promptLinkRepositoryName,
} from "@t3tools/shared/promptLinks";
import { parseThreadLinkPrompt } from "@t3tools/shared/promptLinksCopy";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { PromptLinkOpener } from "./hostedPromptLink.ts";
import { currentLocale, localeOf, messagesFor } from "../../i18n/messages.ts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Checkbox,
  LinkButton,
  StandalonePage,
} from "../../ui/index.ts";

// apps/web/src/components/promptLinks/HostedPromptLinkLanding.tsx: what a prompt link on the
// hosted app will open, with "Open in desktop app" and, once a computer is connected here,
// "Continue here".

const DESKTOP_DOWNLOAD_URL = "https://t3.codes/download";

interface LinkSummary {
  readonly title: string;
  readonly description: string;
  readonly prompt: LinkedPrompt | null;
  readonly details: ReadonlyArray<string>;
}

function summarize(
  appPath: string,
  m: M,
): { ok: true; value: LinkSummary } | { ok: false; error: string } {
  const promptHeader = {
    title: m(msg("Open this prompt")),
    description: m(msg("It opens as a draft. Nothing runs until you press Send.")),
  };
  const url = new URL(appPath, "https://app.invalid");
  if (url.pathname !== "/new") {
    const prompt = parseThreadLinkPrompt(url.search, m, { locale: localeOf(m) });
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      value:
        prompt.value === null
          ? {
              title: m(msg("Open this thread")),
              description: m(
                msg("It opens in T3 Code if you're connected to the machine it runs on."),
              ),
              prompt: null,
              details: [],
            }
          : {
              ...promptHeader,
              prompt: prompt.value,
              details: [m(msg("Opens one of your threads."))],
            },
    };
  }
  // This page may have no environment to ask. The app that opens the link checks its host.
  const link = parseNewThreadLink(url.search, m, { locale: localeOf(m), anyHost: true });
  if (!link.ok) return link;
  if (link.value.kind === "pull-request") {
    const { repository, number } = link.value.pullRequest;
    return {
      ok: true,
      value: {
        ...promptHeader,
        prompt: link.value.prompt,
        details: [
          m(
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
      ...promptHeader,
      prompt: link.value.prompt,
      details: [
        repository
          ? m(msg`Repository ${{ repository: promptLinkRepositoryName(repository) }}`)
          : m(msg("No project")),
        ...(provider
          ? [m(msg`Model ${{ model: model ? `${provider} ${model}` : provider }}`)]
          : []),
      ],
    },
  };
}

/** Sends the page to the desktop app's deep link, as "Open in desktop app" does. */
class OpenDeepLink extends Command.Service<OpenDeepLink>()("prompt-links/OpenDeepLink", {
  args: { url: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }) =>
      Effect.sync(() => {
        window.location.href = url;
      }),
    ),
  );
}

let checkedDocumentEntry = false;

/**
 * A reload, a tab the browser discarded, and Back from another site return to the entry this
 * document loaded, while following the link again loads a new one. Only the first landing a
 * document shows can be that entry.
 */
const returnsToDocumentEntry = () => {
  const first = !checkedDocumentEntry;
  checkedDocumentEntry = true;
  if (!first || typeof performance === "undefined") return false;
  const [loaded] = performance.getEntriesByType("navigation") as Array<PerformanceNavigationTiming>;
  const loadedUrl = loaded === undefined ? null : URL.parse(loaded.name);
  if (
    loadedUrl === null ||
    loadedUrl.pathname + loadedUrl.search !== location.pathname + location.search
  ) {
    return false;
  }
  return (
    (document as Document & { readonly wasDiscarded?: boolean }).wasDiscarded === true ||
    loaded?.type === "reload" ||
    loaded?.type === "back_forward"
  );
};

/** Whether this landing returns to an entry that already launched the app, so it must not again. */
export class CheckRevisit extends Command.Service<CheckRevisit>()("prompt-links/CheckRevisit", {
  args: {},
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sync(returnsToDocumentEntry)));
}

/** The checkbox is on while a choice is saved, or once ticked for the next choice. */
const remembers = (opener: PromptLinkOpener, model: { readonly rememberNextChoice: boolean }) =>
  opener !== null || model.rememberNextChoice;

export const HostedPromptLinkLandingMessage = UiSchema.TaggedEnum({
  ToggledRemember: { remember: Schema.Boolean },
  PressedOpenInApp: {},
  PressedContinueHere: {},
  CheckedRevisit: { revisit: Schema.Boolean },
});
const Msg = HostedPromptLinkLandingMessage;

export const HostedPromptLinkLandingEvents = UiSchema.TaggedEnum({
  /** The remembered choice changed; null forgets it. */
  ChangedOpener: { opener: PromptLinkOpener },
  ContinuedHere: {},
});

export const HostedPromptLinkLanding = Html.component({
  name: "HostedPromptLinkLanding",
  props: Schema.Struct({
    appPath: Schema.String,
    canContinue: Schema.Boolean,
    /** The choice "Remember my choice" saved, which the checkbox shows and can clear. */
    opener: PromptLinkOpener,
  }),
  model: Schema.Struct({
    lastChoice: PromptLinkOpener,
    rememberNextChoice: Schema.Boolean,
  }),
  message: Msg,
  events: HostedPromptLinkLandingEvents,
  reads: { i18n: I18n },
})
  .make({
    // Only "open in the app" remembered before this page opened opens it; remembering it here
    // must not. Back to this entry restores it, which skips the launch.
    init: ($) => {
      const step = $.set({ lastChoice: $.props.opener, rememberNextChoice: false });
      const summary = summarize($.props.appPath, messagesFor(currentLocale()));
      return $.props.opener === "app" && summary.ok
        ? step.run(
            CheckRevisit.make({}).pipe(
              Command.map((revisit) => Msg.CheckedRevisit({ revisit })),
              Command.skipOnRestore,
            ),
          )
        : step;
    },
    update: {
      ToggledRemember: ($, { remember }) =>
        $.evolve({ rememberNextChoice: remember }).emit(
          HostedPromptLinkLandingEvents.ChangedOpener({
            opener: remember ? $.model.lastChoice : null,
          }),
        ),
      CheckedRevisit: ($, { revisit }) =>
        revisit ? $ : $.run(OpenDeepLink.make({ url: promptLinkDeepLink($.props.appPath) })),
      PressedOpenInApp: ($) => {
        const step = $.evolve({ lastChoice: "app" });
        return remembers($.props.opener, $.model)
          ? step.emit(HostedPromptLinkLandingEvents.ChangedOpener({ opener: "app" }))
          : step;
      },
      PressedContinueHere: ($) => {
        const step = $.evolve({ lastChoice: "browser" });
        return (
          remembers($.props.opener, $.model)
            ? step.emit(HostedPromptLinkLandingEvents.ChangedOpener({ opener: "browser" }))
            : step
        ).emit(HostedPromptLinkLandingEvents.ContinuedHere());
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const summary = summarize(h.props.appPath, m);
      if (!summary.ok) {
        return StandalonePage.Root(h, {
          children: [
            StandalonePage.Header(h, {
              title: m(msg("Could not open the link")),
              description: summary.error,
            }),
          ],
        });
      }
      const { title, description, prompt, details } = summary.value;
      const onPhone = /android|iphone|ipad/i.test(navigator.userAgent);
      const hidden = prompt?.hiddenCharacters ?? 0;
      return StandalonePage.Root(h, {
        children: [
          StandalonePage.Header(h, { title, description }),
          hidden > 0
            ? Alert(h, { variant: "error" })
                .class("mt-5")
                .children(
                  AlertTitle(h).children(
                    m(msg("This prompt had hidden characters, it may be malicious")),
                  ),
                  AlertDescription(h).children(
                    m(
                      msg`${plural(
                        { count: hidden },
                        {
                          one: part`T3 Code removed ${{ count: hidden }} hidden character. Read the prompt before you send it.`,
                          other: part`T3 Code removed ${{ count: hidden }} hidden characters. Read the prompt before you send it.`,
                        },
                      )}`,
                    ),
                  ),
                )
            : null,
          prompt === null
            ? null
            : h.pre
                .class(
                  "mt-5 max-h-72 overflow-auto rounded-lg border border-border bg-background p-3 text-sm whitespace-pre-wrap",
                )
                .children(prompt.text),
          details.length > 0
            ? h.p.class("mt-3 text-xs text-muted-foreground").children(details.join(" · "))
            : null,
          h.div.class("mt-6 flex flex-wrap gap-2").children(
            LinkButton(h, { href: promptLinkDeepLink(h.props.appPath), external: false })
              .on("click", Msg.PressedOpenInApp())
              .children(onPhone ? m(msg("Open in app")) : m(msg("Open in desktop app"))),
            h.props.canContinue
              ? Button(h, { variant: "outline", onPress: Msg.PressedContinueHere() }).children(
                  m(msg("Continue here")),
                )
              : null,
            LinkButton(h, {
              href: DESKTOP_DOWNLOAD_URL,
              variant: "ghost",
              external: false,
            }).children(m(msg("Get T3 Code"))),
          ),
          h.label.class("mt-4 flex items-center gap-2 text-sm text-muted-foreground").children(
            Checkbox(h, {
              key: "remember",
              checked: remembers(h.props.opener, model),
              onCheckedChange: (remember) => Msg.ToggledRemember({ remember }),
            }),
            m(msg("Remember my choice")),
          ),
        ],
      });
    },
  })
  .pipe(Component.provide(OpenDeepLink.layer), Component.provide(CheckRevisit.layer));
