import "@t3tools/shared/browserPolyfills";
import "@fontsource-variable/inter";
import "./index.css";

import * as Router from "effect/ui/Router";
import { DevTools } from "@effect/ui-devtools";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as BrowserRouter from "effect/ui/html/BrowserRouter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { App, appHostLayer } from "./components/App.ts";
import { crashErrorOf, renderCrashPage } from "./components/app/CrashPage.ts";
import { MarkdownAudioElement } from "./components/media/MarkdownAudio.ts";
import { MarkdownVideoElement } from "./components/media/MarkdownVideo.ts";
import { VoiceNoteElement } from "./components/media/VoiceNote.ts";
import { MarkdownMentionElement } from "./components/thread/MarkdownMention.ts";
import { systemUiLanguages } from "./components/app/desktopShell.ts";
import { loadLocale, resolveUiLocale } from "./i18n/messages.ts";
import { removeBootShell } from "./lib/bootShell.ts";
import { syncDocumentPinchZoomAttribute } from "./lib/pinchZoom.ts";
import { skipEmbeddedPages } from "./lib/skipEmbeddedPages.ts";
import { applyT3ThemeColors } from "./lib/theme.ts";
import { AppRoute } from "./routes.ts";
import { readResolvedTheme, savedLanguage } from "./services/SettingsCoreApi.ts";
import { trackKeyboardLayout } from "@t3tools/shared/keyboardLayout";

// As apps/web's startup: the terminal reads keys through the current keyboard layout.
const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

import.meta.hot?.dispose(skipEmbeddedPages(window.history));

const stopSyncingPinchZoom = syncDocumentPinchZoomAttribute();
import.meta.hot?.dispose(stopSyncingPinchZoom);

const storedTheme = readResolvedTheme();
applyT3ThemeColors(
  storedTheme.colors,
  storedTheme.appearance,
  storedTheme.themeId,
  storedTheme.syntax,
  { immediate: true },
);

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing #root element");
}

// Chat markdown's videos, audio and mention chips are `<t3-markdown-video>`, `<t3-markdown-audio>`
// and `<t3-markdown-mention>` elements, and the prompt's voice notes `<t3-voice-note>`, defined for
// the app's lifetime.
const Main = Layer.mergeAll(
  BrowserHost.mount(App, Router.props(AppRoute), root),
  MarkdownVideoElement,
  MarkdownAudioElement,
  MarkdownMentionElement,
  VoiceNoteElement,
).pipe(
  Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
  Layer.provide(appHostLayer),
  Layer.provide(import.meta.env.DEV ? DevTools.layer({ position: "BottomRight" }) : Layer.empty),
);

// As apps/web's startup: the saved language's catalog loads before the first render, so the
// app (and the router's page announcement) never shows English first. A failed load renders English.
const loadSavedLanguage = savedLanguage.pipe(
  Effect.flatMap((language) => loadLocale(resolveUiLocale(language, systemUiLanguages()))),
  Effect.ignore,
);

// apps/web's root error view: an app that stops on a failure shows what broke instead of a blank page.
const launch = (): void => {
  loadSavedLanguage.pipe(
    Effect.andThen(Layer.launch(Main)),
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            // apps/web's boot error replaces the shell; this page renders beneath it.
            removeBootShell();
            renderCrashPage(root, crashErrorOf(cause), () => {
              root.replaceChildren();
              launch();
            });
          }),
    ),
    Effect.runFork,
  );
};
// Development only: `?fixture=pull-requests` shows the pull request page over the tests' fake server,
// `?fixture=background-work` the Background work line and its Details with subagent rows,
// `?fixture=file-links` a reply with file links for the file link dialog.
const fixture = import.meta.env.DEV ? new URLSearchParams(location.search).get("fixture") : null;
if (fixture !== null) removeBootShell();
if (import.meta.env.DEV && fixture === "pull-requests") {
  void import("./dev/pullRequestFixture.ts").then(({ mountPullRequestFixture }) =>
    Effect.runFork(Layer.launch(mountPullRequestFixture(root))),
  );
} else if (import.meta.env.DEV && fixture === "file-links") {
  void import("./dev/fileLinkFixture.ts").then(({ mountFileLinkFixture }) =>
    Effect.runFork(Layer.launch(mountFileLinkFixture(root))),
  );
} else if (import.meta.env.DEV && fixture === "background-work") {
  void import("./dev/backgroundWorkFixture.ts").then(({ mountBackgroundWorkFixture }) =>
    Effect.runFork(Layer.launch(mountBackgroundWorkFixture(root))),
  );
} else {
  launch();
}
