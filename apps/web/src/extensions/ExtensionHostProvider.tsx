import { useAtomValue } from "@effect/atom-react";
import { installedAddon } from "@t3tools/contracts/extension";
import { ExtensionHostContext, type ExtensionHost } from "@t3tools/extension-api/web";
import { useRouter, type AnyRouter } from "@tanstack/react-router";
import { useLocale } from "gt-react";
import { useEffect, type ReactNode } from "react";

import { openTargetBeside } from "../components/split/openInSplit";
import { hrefToPaneTarget } from "../components/split/paneTargets";
import { usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { loadWebAddon } from "./addon/webAddon";
import { createExtensionHost } from "./extensionHost";
import { useWebExtension, type WebExtension } from "./webExtension";

/** The control that connects this server to the remote its signed client calls. */
export const SIGN_IN_PATH = "/settings/messaging#trusphere-connection";

const hosts = new Map<string, ExtensionHost>();

function hostFor(
  router: AnyRouter,
  extension: WebExtension | null,
  environmentId: string | null,
  locale: string,
) {
  if (extension === null) return null;
  const key = `${extension.id}\u0000${environmentId ?? ""}\u0000${locale}`;
  let host = hosts.get(key);
  if (host === undefined) {
    const navigate = (path: string) => router.history.push(path);
    host = createExtensionHost({
      extension,
      environmentId: environmentId as never,
      locale,
      navigation: {
        navigate,
        openInPane: (path) => {
          const target = hrefToPaneTarget(path);
          if (target === null || !openTargetBeside(target)) navigate(path);
        },
        openSignIn: () => navigate(SIGN_IN_PATH),
      },
    });
    hosts.set(key, host);
  }
  return host;
}

/**
 * Whether the app has the extension and the primary environment's server runs and allows it now.
 * When that server runs an add-on, this loads the exact generation it advertises, and reloads the
 * renderer if the server moves to another one.
 */
export function useExtensionAvailable(): boolean {
  const extension = useWebExtension();
  const environmentId = usePrimaryEnvironmentId();
  const advertised = useAtomValue(environmentPresentations.serverConfigsAtom, (configs) => {
    const environment =
      environmentId === null ? undefined : configs.get(environmentId)?.environment;
    const id = environment?.capabilities.extensions?.[0];
    if (id === undefined || environment === undefined) return null;
    const addon = environment.capabilities.addon;
    // A primitive key: the selector re-runs on every config change.
    return [
      id,
      environment.serverVersion,
      addon?.id === id ? addon.manifestSha256 : "",
      addon?.id === id ? addon.truhubVersion : "",
    ].join("\u0000");
  });
  const [id = "", serverVersion = "", manifestSha256 = "", truhubVersion = ""] =
    advertised?.split("\u0000") ?? [];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches the add-on from the server, an external system, when the server advertises a generation.
  useEffect(() => {
    if (manifestSha256 === "") return;
    void loadWebAddon({ id, manifestSha256, truhubVersion }, serverVersion);
  }, [id, manifestSha256, truhubVersion, serverVersion]);
  if (extension === null || id !== extension.id) return false;
  // The registry records the add-on before the install notifies subscribers, so this render sees it.
  return manifestSha256 === "" || installedAddon()?.manifestSha256 === manifestSha256;
}

/** Gives extension components the app's side of their hooks. */
export function ExtensionHostProvider({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const extension = useWebExtension();
  const environmentId = usePrimaryEnvironmentId();
  const locale = useLocale();
  const host = hostFor(router, extension, environmentId, locale);
  if (host === null) return children;
  return <ExtensionHostContext value={host}>{children}</ExtensionHostContext>;
}
