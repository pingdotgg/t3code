import "./i18n/initializeI18n";

// Defer the EPUB viewer graph so bundled dev does not compile it during the initial build.
void import("./epubPreviewApp");
