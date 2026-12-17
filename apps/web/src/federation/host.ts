import { getInstance } from "@module-federation/runtime";
import { validateManifestUrl } from "@t3tools/plugin-api/release";

export function resolveHostRemoteEntry(entry: string, pageHref: string): string {
  const page = new URL(pageHref);
  const remote = new URL(entry, page);
  // Electron serves the app from its own privileged origin, which is as trusted as the bundle.
  const desktopOrigin =
    (page.protocol === "t3code:" || page.protocol === "t3code-dev:") &&
    remote.protocol === page.protocol &&
    remote.host === page.host;
  validateManifestUrl(remote.href, {
    allowOrigins: desktopOrigin ? [remote.origin] : [],
  });
  return remote.href;
}

export async function loadHostRemote<T>({
  entry,
  expose,
  pageHref = window.location.href,
}: {
  readonly entry: string;
  readonly expose: string;
  readonly pageHref?: string;
}): Promise<T> {
  const entryUrl = resolveHostRemoteEntry(entry, pageHref);
  const federation = getInstance((instance) => instance.name === "t3_web_host");
  if (!federation) throw new Error("The web federation host has not initialized.");
  const name = `t3_remote_${encodeURIComponent(entryUrl)}`;
  federation.registerRemotes([{ name, entry: entryUrl }]);

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const remote = await Promise.race([
      federation.loadRemote<T>(`${name}/${expose.replace(/^\.\//, "")}`),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Remote module loading timed out.")), 10_000);
      }),
    ]);
    return remote as T;
  } finally {
    clearTimeout(timeout);
  }
}
