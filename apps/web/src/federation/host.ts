import { getInstance } from "@module-federation/runtime";
import { validateManifestUrl } from "@t3tools/plugin-api/release";

export function isInstalledProviderEntry(entry: string): boolean {
  return (
    /^\/federation\/installed\/[a-f0-9]{64}\/web\/[a-zA-Z0-9_@.+/-]+$/.test(entry) &&
    entry
      .split("/")
      .slice(1)
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function resolveHostRemoteEntry(entry: string, pageHref: string): string {
  const page = new URL(pageHref);
  const remote = new URL(entry, page);
  const applicationOrigin =
    (page.protocol === "t3code:" ||
      page.protocol === "t3code-dev:" ||
      (page.protocol === "http:" && isInstalledProviderEntry(entry))) &&
    remote.protocol === page.protocol &&
    remote.host === page.host;
  validateManifestUrl(remote.href, {
    allowOrigins: applicationOrigin ? [remote.origin] : [],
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
