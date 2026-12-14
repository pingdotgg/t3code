import {
  DESKTOP_APP_ID,
  DESKTOP_HOME_DIRECTORY,
  PRODUCT_NAME,
  RELEASE_REPOSITORY,
  SERVICE_NAME,
} from "@t3tools/shared/productName";

// Without these, the server's own updater and background service belong to the official T3 Code:
// it would download T3 Code over the fork, and take over T3 Code's service and data folder. They
// are put in at build time so upstream's files, and the tests that name them, merge unchanged.
const REPLACEMENTS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  "packages/shared/src/cliRelease.ts": [
    [
      `const CLI_RELEASE_REPOSITORY = "pingdotgg/t3code";`,
      `const CLI_RELEASE_REPOSITORY = "${RELEASE_REPOSITORY}";`,
    ],
  ],
  "apps/server/src/cloud/bootService.ts": [
    [`const BOOT_SERVICE_NAME = "t3code";`, `const BOOT_SERVICE_NAME = "${SERVICE_NAME}";`],
    [
      `BOOT_SERVICE_LAUNCHD_LABEL = "com.t3tools.t3code.service";`,
      `BOOT_SERVICE_LAUNCHD_LABEL = "${DESKTOP_APP_ID}.service";`,
    ],
    [
      `path.join(localAppData, "t3code", BOOT_SERVICE_TASK_FILE)`,
      `path.join(localAppData, "${SERVICE_NAME}", BOOT_SERVICE_TASK_FILE)`,
    ],
    [`"Description=T3 Code server"`, `"Description=${PRODUCT_NAME} server"`],
    [
      `<Description>T3 Code server</Description>`,
      `<Description>${PRODUCT_NAME} server</Description>`,
    ],
    [`systemctl --user status t3code.service`, `systemctl --user status ${SERVICE_NAME}.service`],
  ],
  "apps/server/src/serviceLauncher.ts": [
    [
      `NodePath.win32.join(localAppData, "t3code", unitName)`,
      `NodePath.win32.join(localAppData, "${SERVICE_NAME}", unitName)`,
    ],
    ["`t3code-${domain}-${userName}`", `\`${SERVICE_NAME}-\${domain}-\${userName}\``],
  ],
  "apps/server/src/cli/update.ts": [[`"/t3code.service"`, `"/${SERVICE_NAME}.service"`]],
  "apps/server/src/os-jank.ts": [
    [
      `join(yield* HostProcess.HomeDirectory, ".t3")`,
      `join(yield* HostProcess.HomeDirectory, "${DESKTOP_HOME_DIRECTORY}")`,
    ],
  ],
  "apps/server/src/cli/browser.ts": [
    [`path.join(home, ".t3")`, `path.join(home, "${DESKTOP_HOME_DIRECTORY}")`],
  ],
};

const sourceFileOf = (id: string) => {
  const path = id.replaceAll("\\", "/").replace(/\?.*$/, "");
  return Object.keys(REPLACEMENTS).find((file) => path.endsWith(`/${file}`));
};

/**
 * Gives a build Moorage Next's identity. It fails rather than leave one of upstream's names in:
 * when a line above is gone from its file, or a file in `required` is not part of the build.
 */
export function moorageNextIdentityPlugin(input: { readonly required: ReadonlyArray<string> }) {
  const seen = new Set<string>();
  return {
    name: "moorage-next:identity",
    transform(code: string, id: string) {
      const file = sourceFileOf(id);
      if (file === undefined) return;
      let replaced = code;
      for (const [from, to] of REPLACEMENTS[file] ?? []) {
        if (replaced.split(from).length !== 2) {
          throw new Error(
            `${file} no longer has exactly one \`${from}\`. T3 Code changed it: update scripts/lib/moorage-next-identity.ts, or this build would use the official T3 Code's releases or service.`,
          );
        }
        replaced = replaced.replace(from, () => to);
      }
      seen.add(file);
      return { code: replaced, map: null };
    },
    buildEnd(error?: Error) {
      if (error !== undefined) return;
      const missing = input.required.filter((file) => !seen.has(file));
      if (missing.length > 0) {
        throw new Error(
          `This build does not contain ${missing.join(", ")}, where Moorage Next's identity goes in. T3 Code moved it: update scripts/lib/moorage-next-identity.ts.`,
        );
      }
    },
  };
}

/** The bootstrap holds only the service launcher; the rest of the server is in its own bundle. */
export const BOOTSTRAP_IDENTITY_FILES = ["apps/server/src/serviceLauncher.ts"];
export const SERVER_IDENTITY_FILES = Object.keys(REPLACEMENTS);
