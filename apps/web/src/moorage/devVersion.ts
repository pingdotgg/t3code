import { APP_BASE_NAME } from "../branding";

/**
 * The dev version's name, which ends a tab's title so it is never taken for the installed one.
 * `vp run dev --share --built` builds for production but sets the release channel to "dev"; the
 * same test in apps/web/vite/devVersion.ts gives it its own icon.
 */
export const DEV_VERSION_NAME =
  import.meta.env.DEV || import.meta.env.VITE_RELEASE_CHANNEL === "dev"
    ? `${APP_BASE_NAME} Dev`
    : null;
