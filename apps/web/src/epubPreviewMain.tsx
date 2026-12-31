import "./i18n/initializeI18n";
import { epubPreviewRequest } from "@dume/shared/filePreview";
import { T } from "gt-react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/outfit";
import "./index.css";
import { OfficeFilePreview } from "./components/files/OfficeFilePreview";
import { SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { I18nProvider } from "./i18n/I18nProvider";
import { refreshTheme } from "./hooks/useTheme";

const request = epubPreviewRequest(new URL(location.href));
const root = document.getElementById("dume-epub-preview");
if (root) {
  refreshTheme();
  createRoot(root).render(
    <I18nProvider>
      <SharedTooltipProvider>
        {request ? (
          <OfficeFilePreview {...request} kind="epub" />
        ) : (
          <p className="p-4 text-sm">
            <T>The file is unavailable.</T>
          </p>
        )}
      </SharedTooltipProvider>
    </I18nProvider>,
  );
}
