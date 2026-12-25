import "./i18n/initializeI18n";
import { GTProvider, setLocale } from "gt-react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";

import { SharedArtifactPage } from "./components/artifacts/shared/SharedArtifactPage";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./i18n/locales";

/**
 * A page of its own, not a route of the app: whoever opens a share link gets a viewer, without the
 * code that reads chats or talks to agents. Keep app modules out of its static imports; even `cn`
 * brings the message drafts along.
 */
const root = document.getElementById("t4-shared-artifact");
if (root) {
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const followSystem = () => document.documentElement.classList.toggle("dark", dark.matches);
  followSystem();
  dark.addEventListener("change", followSystem);
  // Pasting another link over this one changes only the hash, which loads nothing by itself.
  window.addEventListener("hashchange", () => window.location.reload());
  const { catalogLocale } = resolveWebLocaleSelection("system", navigator.languages, undefined);
  void setLocale(catalogLocale)
    .catch(() => setLocale(DEFAULT_LOCALE))
    .then(() =>
      createRoot(root).render(
        <GTProvider>
          <SharedArtifactPage />
        </GTProvider>,
      ),
    );
}
