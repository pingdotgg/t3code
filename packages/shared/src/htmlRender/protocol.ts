export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "t3/notifications/shortcuts";
export const KEY_DOWN_METHOD = "t3/notifications/keydown";
export const OPEN_IMAGE_METHOD = "t3/notifications/open-image";

export const THEME_FRAGMENT_KEY = "t3-theme";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "t3-contain-scroll";

export const INERT_LINKS_FRAGMENT_KEY = "t3-inert-links";

export const FILE_PREVIEW_SCROLL_METHOD = "t3/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "t3/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD = "t3/notifications/file-preview-scroll-restored";
// Tells the host that the reader entered the page, so it sends the shortcuts only then.
export const FILE_PREVIEW_FOCUSED_METHOD = "t3/notifications/file-preview-focused";
