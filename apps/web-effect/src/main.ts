import "@fontsource-variable/inter";
import "./index.css";

import { Router } from "@effect/ui";
import { DevTools } from "@effect/ui-devtools";
import { BrowserHost, BrowserRouter } from "@effect/ui/html";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { App } from "./components/App.ts";
import { crashErrorOf, renderCrashPage } from "./components/app/CrashPage.ts";
import { startWorkspaceFocusTracking } from "./components/app/workspaceFocus.ts";
import { startWindowChrome } from "./components/app/desktopShell.ts";
import { applyT3ThemeColors } from "./lib/theme.ts";
import { AppRoute } from "./routes.ts";
import * as Layers from "./services/layers.ts";
import { readResolvedTheme } from "./services/SettingsCoreApi.ts";

const storedTheme = readResolvedTheme();
applyT3ThemeColors(
  storedTheme.colors,
  storedTheme.appearance,
  storedTheme.themeId,
  storedTheme.syntax,
  { immediate: true },
);

startWorkspaceFocusTracking();
startWindowChrome();

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing #root element");
}

const Main = BrowserHost.mount(App, Router.props(AppRoute), root).pipe(
  Layer.provide(Layers.layer),
  Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
  Layer.provide(import.meta.env.DEV ? DevTools.layer({ position: "BottomRight" }) : Layer.empty),
);

// apps/web's root error view: an app that stops on a failure shows what broke instead of a blank page.
Layer.launch(Main).pipe(
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.sync(() => renderCrashPage(root, crashErrorOf(cause))),
  ),
  Effect.runFork,
);
