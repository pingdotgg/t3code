import { useAtomValue } from "@effect/atom-react";
import { ExtensionHostContext, type ExtensionHost } from "@t3tools/extension-api/web";
import { useRouter, type AnyRouter } from "@tanstack/react-router";
import { useLocale } from "gt-react";
import type { ReactNode } from "react";

import { openTargetBeside } from "../components/split/openInSplit";
import { hrefToPaneTarget } from "../components/split/paneTargets";
import { usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { createExtensionHost } from "./extensionHost";
import { WEB_EXTENSION } from "./webExtension";

/** The control that connects this server to the remote its signed client calls. */
export const SIGN_IN_PATH = "/settings/messaging#trusphere-connection";

const hosts = new Map<string, ExtensionHost>();

function hostFor(router: AnyRouter, environmentId: string | null, locale: string) {
  if (WEB_EXTENSION === null) return null;
  const key = `${environmentId ?? ""}\u0000${locale}`;
  let host = hosts.get(key);
  if (host === undefined) {
    const navigate = (path: string) => router.history.push(path);
    host = createExtensionHost({
      extension: WEB_EXTENSION,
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

/** Whether the build has the extension and the primary environment's server runs it too. */
export function useExtensionAvailable(): boolean {
  const environmentId = usePrimaryEnvironmentId();
  return useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      WEB_EXTENSION !== null &&
      environmentId !== null &&
      (configs.get(environmentId)?.environment.capabilities.extensions ?? []).includes(
        WEB_EXTENSION.id,
      ),
  );
}

/** Gives extension components the app's side of their hooks. */
export function ExtensionHostProvider({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const environmentId = usePrimaryEnvironmentId();
  const locale = useLocale();
  const host = hostFor(router, environmentId, locale);
  if (host === null) return children;
  return <ExtensionHostContext value={host}>{children}</ExtensionHostContext>;
}
