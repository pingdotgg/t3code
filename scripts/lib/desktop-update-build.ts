import {
  parseDesktopUpdateRepository,
  resolveDesktopUpdateRepository,
} from "@t3tools/shared/productConfig";
import type { Plugin } from "vite-plus";

export const DESKTOP_UPDATE_BUNDLE_FILE = "desktop-update-repository.json";

export function desktopUpdateBuildConfig(env: Readonly<Record<string, string | undefined>>) {
  const repository = resolveDesktopUpdateRepository(env);
  const slug = repository && `${repository.owner}/${repository.name}`;
  return {
    define: {
      __T3CODE_DESKTOP_UPDATE_RELEASES_URL__: JSON.stringify(
        slug && `https://github.com/${slug}/releases`,
      ),
    },
    plugin: {
      name: "t3code:desktop-update-repository",
      apply: "build",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: DESKTOP_UPDATE_BUNDLE_FILE,
          source: JSON.stringify(slug),
        });
      },
    } satisfies Plugin,
  };
}

export function decodeDesktopUpdateBundleRepository(contents: string) {
  const slug: unknown = JSON.parse(contents);
  if (slug === null) return null;
  if (typeof slug !== "string") {
    throw new Error(`${DESKTOP_UPDATE_BUNDLE_FILE} must contain a repository slug or null.`);
  }
  return parseDesktopUpdateRepository(slug, DESKTOP_UPDATE_BUNDLE_FILE);
}
