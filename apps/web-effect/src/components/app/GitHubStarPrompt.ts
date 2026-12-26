import {
  asksAfterPrompts,
  GITHUB_STAR_PROMPT_IDLE_MS,
  GITHUB_STAR_PROMPT_URL,
  isStarPromptDismissed,
  isWaitingForServerSettings,
} from "@t3tools/client-runtime/github-star-prompt";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { isElectron } from "../../lib/desktop.ts";
import {
  GitHubStarPrompt as StarPromptService,
  StarPromptChoice,
} from "../../services/GitHubStarPrompt.ts";
import { Star } from "lucide";

import { LucideIcon, Toast } from "../../ui/index.ts";
import { OpenExternal } from "../pullRequest/listShared.ts";

// apps/web's GitHubStarPrompt: after more than five sent prompts, once per session and only when
// the focused page has gone 30 seconds without input, a toast asks for a star on GitHub. It never
// asks again once dismissed in local storage, client settings or any server, or once the
// environment's GitHub account starred the repo. App draws the toast's buttons from its `type`.

/** The toast's id; App matches it to draw the buttons. */
export const GITHUB_STAR_TOAST_ID = "github-star-prompt";
/** The toast's `type` in each phase, which App reads to pick the buttons. */
export const GITHUB_STAR_TOAST_TYPES = {
  asking: "github-star",
  starring: "github-star:starring",
  needsClick: "github-star:open",
} as const;

const Server = Schema.Struct({
  environmentId: EnvironmentId,
  generation: Schema.NullOr(Schema.Number),
  dismissed: Schema.NullOr(Schema.Boolean),
  canWriteSettings: Schema.Boolean,
});

const Phase = Schema.Literals([
  /** Counting prompts. */
  "idle",
  /** A count passed five: reading the star and the settings. */
  "checking",
  "waitingForIdle",
  "asking",
  "starring",
  /** Starring failed and the browser needs a fresh click to open GitHub. */
  "needsClick",
  "thanked",
  /** Asked, or dismissed: nothing more this session. */
  "done",
]);
type Phase = typeof Phase.Type;

export const GitHubStarPromptMessage = UiSchema.TaggedEnum({
  ReadLocalDismissal: { dismissed: Schema.Boolean },
  SentPrompt: { environmentId: EnvironmentId },
  CountedPrompt: { environmentId: EnvironmentId, count: Schema.NullOr(Schema.Number) },
  CheckedStarred: { starred: Schema.NullOr(Schema.Boolean) },
  ReceivedServers: { servers: Schema.Array(Server) },
  ReceivedClientDismissal: { dismissed: Schema.Boolean },
  ActedOnPage: {},
  LeftWindow: {},
  WaitedIdle: { focused: Schema.Boolean },
  ChoseAction: { choice: StarPromptChoice },
  StarredRepository: { starred: Schema.Boolean },
  CheckedClickActivation: { canOpen: Schema.Boolean },
});

const Model = Schema.Struct({
  phase: Phase,
  environmentId: Schema.NullOr(EnvironmentId),
  /** Dismissed here, or read from local storage. */
  dismissed: Schema.Boolean,
  clientDismissed: Schema.Boolean,
  servers: Schema.Array(Server),
});
type Model = typeof Model.Type;

const dismissedAnywhere = (model: Model) =>
  isStarPromptDismissed({
    session: model.dismissed,
    localStorage: false,
    clientSettings: model.clientDismissed,
    servers: model.servers,
  });

const Msg = GitHubStarPromptMessage;

export class ReadLocalDismissal extends Command.Service<ReadLocalDismissal>()(
  "t3/GitHubStarPrompt/ReadLocalDismissal",
  { args: {}, success: Msg },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(StarPromptService),
      (service) => () =>
        Effect.map(service.localDismissed, (dismissed) => Msg.ReadLocalDismissal({ dismissed })),
    ),
  );
}

export class CountPrompt extends Command.Service<CountPrompt>()("t3/GitHubStarPrompt/CountPrompt", {
  args: { environmentId: EnvironmentId },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(StarPromptService),
      (service) =>
        ({ environmentId }) =>
          Effect.gen(function* () {
            // Another tab may have dismissed it; that dismissal counts here too.
            if (yield* service.localDismissed) return Msg.ReadLocalDismissal({ dismissed: true });
            return Msg.CountedPrompt({ environmentId, count: yield* service.countPrompt });
          }),
    ),
  );
}

export class CheckStarred extends Command.Service<CheckStarred>()(
  "t3/GitHubStarPrompt/CheckStarred",
  { args: { environmentId: EnvironmentId }, success: Msg },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(StarPromptService),
      (service) =>
        ({ environmentId }) =>
          Effect.map(service.checkStarred(environmentId), (starred) =>
            Msg.CheckedStarred({ starred }),
          ),
    ),
  );
}

export class SaveDismissal extends Command.Service<SaveDismissal>()(
  "t3/GitHubStarPrompt/SaveDismissal",
  { args: { servers: Schema.Array(Server) }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(StarPromptService),
      (service) =>
        ({ servers }) =>
          Effect.as(service.saveDismissal(servers), Component.noop),
    ),
  );
}

/** apps/web's one burst out of the toast; the library loads only here and its canvas stops when done. */
export class Celebrate extends Command.Service<Celebrate>()("t3/GitHubStarPrompt/Celebrate", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.promise(() =>
        import("canvas-confetti")
          .then(({ default: confetti }) =>
            confetti({
              particleCount: 160,
              spread: 360,
              startVelocity: 38,
              gravity: 1.6,
              ticks: 140,
              origin: { x: 0.83, y: 0.15 },
              disableForReducedMotion: true,
            }),
          )
          // A burst that can't load or draw is only decoration.
          .catch(() => undefined),
      ).pipe(Effect.as(Component.noop)),
    ),
  );
}

export class StarRepository extends Command.Service<StarRepository>()(
  "t3/GitHubStarPrompt/StarRepository",
  { args: { environmentId: EnvironmentId }, success: Msg },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(StarPromptService),
      (service) =>
        ({ environmentId }) =>
          Effect.map(service.star(environmentId), (starred) => Msg.StarredRepository({ starred })),
    ),
  );
}

/** App's toast buttons post here; the prompt hears them through the service. */
export class ChooseStarPromptAction extends Command.Service<ChooseStarPromptAction>()(
  "t3/GitHubStarPrompt/Choose",
  { args: { choice: StarPromptChoice }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(StarPromptService),
      (service) =>
        ({ choice }) =>
          Effect.as(service.choose(choice), Component.noop),
    ),
  );
}

// Restarted by each input; `switch` drops the wait a newer one replaced.
export const WaitForIdle = Command.make(
  "GitHubStarPrompt.WaitForIdle",
  { args: {}, mode: "switch" },
  () =>
    Effect.sleep(GITHUB_STAR_PROMPT_IDLE_MS).pipe(
      Effect.map(() =>
        GitHubStarPromptMessage.WaitedIdle({
          // Input inside another app or an embedded frame never reaches the page; the next
          // focus starts the wait again.
          focused:
            typeof document === "undefined" ||
            (document.hasFocus() && document.activeElement?.matches("iframe, webview") !== true),
        }),
      ),
    ),
);

// Browsers block new tabs once the click's activation expires; desktop opens through its bridge.
export const CheckClickActivation = Command.make(
  "GitHubStarPrompt.CheckClickActivation",
  { args: {} },
  () =>
    Effect.sync(() =>
      GitHubStarPromptMessage.CheckedClickActivation({
        canOpen:
          isElectron ||
          typeof navigator === "undefined" ||
          navigator.userActivation?.isActive !== false,
      }),
    ),
);

const askToast = (m: M, type: string) => ({
  _tag: "RequestedAdd" as const,
  toast: {
    id: GITHUB_STAR_TOAST_ID,
    title: m(msg("Enjoying T3 Code?")),
    description: m(msg("Give us a star on GitHub to let us know!")),
    type,
    timeout: 0,
  },
});

/** The toast's buttons for App, by the toast's `type`; null for none. */
export const starToastActions = <Msg>(
  m: M,
  type: string | undefined,
  choose: (choice: StarPromptChoice) => Msg,
): ReadonlyArray<Toast.ToastAction<Msg>> | null => {
  const dismiss = {
    label: m(msg("Dismiss")),
    onPress: choose("dismiss"),
    variant: "ghost" as const,
  };
  switch (type) {
    case GITHUB_STAR_TOAST_TYPES.asking:
      return [dismiss, { label: m(msg("Star on GitHub")), onPress: choose("star") }];
    case GITHUB_STAR_TOAST_TYPES.starring:
      return [dismiss, { label: m(msg("Starring…")), onPress: choose("star"), disabled: true }];
    case GITHUB_STAR_TOAST_TYPES.needsClick:
      return [dismiss, { label: m(msg("Open GitHub")), onPress: choose("open") }];
    default:
      return null;
  }
};

/** The toast's leading star; the thank-you keeps its success icon. */
export const starToastIcon = <Msg>(h: Html.H<Msg>, type: string | undefined) =>
  type === "success" ? null : LucideIcon(h, Star).attr("class", "size-4 text-warning-foreground");

const ASKING_PHASES: ReadonlyArray<Phase> = ["asking", "starring", "needsClick"];

export const GitHubStarPrompt = Html.component({
  name: "GitHubStarPrompt",
  model: Model,
  message: GitHubStarPromptMessage,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: ($) =>
      $.set({
        phase: "idle",
        environmentId: null,
        dismissed: false,
        clientDismissed: false,
        servers: [],
      }).run(ReadLocalDismissal.make({})),
    update: {
      // apps/web's startGitHubStarPromptSync: a dismissal kept only in local storage is copied to
      // client settings and the servers.
      ReadLocalDismissal: ($, { dismissed }) => {
        if (!dismissed) return $;
        const asking = ASKING_PHASES.includes($.model.phase);
        const step = $.evolve({ dismissed: true, phase: asking ? "done" : $.model.phase }).run(
          SaveDismissal.make({ servers: $.model.servers }),
        );
        return asking ? step.send(Toast.Owner, Toast.close(GITHUB_STAR_TOAST_ID)) : step;
      },
      SentPrompt: ($, { environmentId }) =>
        $.model.phase !== "idle" || dismissedAnywhere($.model)
          ? $
          : $.run(CountPrompt.make({ environmentId })),
      CountedPrompt: ($, { environmentId, count }) => {
        if ($.model.phase !== "idle" || count === null || !asksAfterPrompts(count)) return $;
        if (dismissedAnywhere($.model) || isWaitingForServerSettings($.model.servers)) return $;
        return $.evolve({ phase: "checking", environmentId }).run(
          CheckStarred.make({ environmentId }),
        );
      },
      CheckedStarred: ($, { starred }) => {
        if ($.model.phase !== "checking") return $;
        // An environment that can't say is asked again on a later prompt.
        if (starred === null) return $.evolve({ phase: "idle" });
        if (starred) {
          return $.evolve({ phase: "done", dismissed: true }).run(
            SaveDismissal.make({ servers: $.model.servers }),
          );
        }
        return $.evolve({ phase: "waitingForIdle" }).run(WaitForIdle.make({}));
      },
      ReceivedServers: ($, { servers }) => {
        const next = { ...$.model, servers };
        if (!dismissedAnywhere(next)) return $.evolve({ servers });
        const asking = ASKING_PHASES.includes($.model.phase);
        const step = $.evolve({
          servers,
          phase: asking || $.model.phase === "waitingForIdle" ? "done" : $.model.phase,
        }).run(SaveDismissal.make({ servers }));
        return asking ? step.send(Toast.Owner, Toast.close(GITHUB_STAR_TOAST_ID)) : step;
      },
      ReceivedClientDismissal: ($, { dismissed }) => {
        if (!dismissed) return $.evolve({ clientDismissed: false });
        const asking = ASKING_PHASES.includes($.model.phase);
        const step = $.evolve({
          clientDismissed: true,
          phase: asking || $.model.phase === "waitingForIdle" ? "done" : $.model.phase,
        }).run(SaveDismissal.make({ servers: $.model.servers }));
        return asking ? step.send(Toast.Owner, Toast.close(GITHUB_STAR_TOAST_ID)) : step;
      },
      ActedOnPage: ($) => ($.model.phase === "waitingForIdle" ? $.run(WaitForIdle.make({})) : $),
      LeftWindow: ($) =>
        $.model.phase === "waitingForIdle" ? $.run(Command.interrupt(WaitForIdle)) : $,
      WaitedIdle: ($, { focused }) => {
        if ($.model.phase !== "waitingForIdle" || !focused) return $;
        // Another tab or server can dismiss while the check or the wait runs.
        if (dismissedAnywhere($.model) || isWaitingForServerSettings($.model.servers)) {
          return $.evolve({ phase: "idle" });
        }
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ phase: "asking" }).send(
          Toast.Owner,
          askToast(m, GITHUB_STAR_TOAST_TYPES.asking),
        );
      },
      ChoseAction: ($, { choice }) => {
        const { phase, environmentId } = $.model;
        if (choice === "star") {
          if (phase !== "asking" || environmentId === null) return $;
          return $.evolve({ phase: "starring" })
            .send(Toast.Owner, {
              _tag: "RequestedUpdate",
              id: GITHUB_STAR_TOAST_ID,
              type: GITHUB_STAR_TOAST_TYPES.starring,
            })
            .run(StarRepository.make({ environmentId }));
        }
        if (phase === "thanked") return $.evolve({ phase: "done" });
        if (!ASKING_PHASES.includes(phase)) return $;
        // Every close path (Dismiss, the close button, Escape, a swipe, Open GitHub) dismisses.
        const step = $.evolve({ phase: "done", dismissed: true })
          .send(Toast.Owner, Toast.close(GITHUB_STAR_TOAST_ID))
          .run(SaveDismissal.make({ servers: $.model.servers }));
        return choice === "open" && phase === "needsClick"
          ? step.run(OpenExternal.make({ url: GITHUB_STAR_PROMPT_URL }))
          : step;
      },
      StarredRepository: ($, { starred }) => {
        // Closed while the request ran (dismissed here, in another tab, or on a server): no thanks.
        if ($.model.phase !== "starring") return $;
        if (!starred) return $.run(CheckClickActivation.make({}));
        const m = messagesFor($.reads.i18n.locale);
        // Thanked in place: a closing and opening toast would slide.
        return $.evolve({ phase: "thanked", dismissed: true })
          .send(Toast.Owner, {
            _tag: "RequestedUpdate",
            id: GITHUB_STAR_TOAST_ID,
            type: "success",
            title: m(msg("Thanks for the star!")),
            description: m(msg("It really helps T3 Code grow.")),
            timeout: 5_000,
          })
          .run(SaveDismissal.make({ servers: $.model.servers }))
          .run(Celebrate.make({}));
      },
      CheckedClickActivation: ($, { canOpen }) => {
        if ($.model.phase !== "starring") return $;
        if (canOpen) {
          return $.evolve({ phase: "done", dismissed: true })
            .send(Toast.Owner, Toast.close(GITHUB_STAR_TOAST_ID))
            .run(
              SaveDismissal.make({ servers: $.model.servers }),
              OpenExternal.make({ url: GITHUB_STAR_PROMPT_URL }),
            );
        }
        return $.evolve({ phase: "needsClick" }).send(Toast.Owner, {
          _tag: "RequestedUpdate",
          id: GITHUB_STAR_TOAST_ID,
          type: GITHUB_STAR_TOAST_TYPES.needsClick,
        });
      },
    },
    subscriptions: ({ model }) => [
      Subscription.make(
        "github-star:sent",
        Stream.unwrap(
          Effect.map(Effect.service(StarPromptService), (service) =>
            service.promptsSent.pipe(
              Stream.map((environmentId) => GitHubStarPromptMessage.SentPrompt({ environmentId })),
            ),
          ),
        ),
      ),
      Subscription.make(
        "github-star:servers",
        Stream.unwrap(
          Effect.map(Effect.service(StarPromptService), (service) =>
            service.servers.pipe(
              Stream.map((servers) => GitHubStarPromptMessage.ReceivedServers({ servers })),
            ),
          ),
        ),
      ),
      Subscription.make(
        "github-star:client",
        Stream.unwrap(
          Effect.map(Effect.service(StarPromptService), (service) =>
            service.clientDismissed.pipe(
              Stream.map((dismissed) =>
                GitHubStarPromptMessage.ReceivedClientDismissal({ dismissed }),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "github-star:choices",
        Stream.unwrap(
          Effect.map(Effect.service(StarPromptService), (service) =>
            service.choices.pipe(
              Stream.map((choice) => GitHubStarPromptMessage.ChoseAction({ choice })),
            ),
          ),
        ),
      ),
      // Input restarts the idle wait: presses, keys, scrolls, and the window regaining focus.
      ...(model.phase === "waitingForIdle"
        ? [
            HtmlSubscription.onDocument("keydown", () => GitHubStarPromptMessage.ActedOnPage(), {
              capture: true,
            }),
            HtmlSubscription.onDocument("mousedown", () => GitHubStarPromptMessage.ActedOnPage(), {
              capture: true,
            }),
            HtmlSubscription.onDocument("pointerup", () => GitHubStarPromptMessage.ActedOnPage(), {
              capture: true,
            }),
            HtmlSubscription.onWindow("scroll", () => GitHubStarPromptMessage.ActedOnPage(), {
              capture: true,
            }),
            HtmlSubscription.onWindow("focus", () => GitHubStarPromptMessage.ActedOnPage()),
            HtmlSubscription.onWindow("blur", () => GitHubStarPromptMessage.LeftWindow()),
          ]
        : []),
    ],
    view: (h) => h.span.class("hidden"),
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        ReadLocalDismissal.layer,
        CountPrompt.layer,
        CheckStarred.layer,
        SaveDismissal.layer,
        StarRepository.layer,
        Celebrate.layer,
      ),
    ),
  );
