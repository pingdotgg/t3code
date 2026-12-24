import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { getLocale } from "gt-react";

import { APP_VERSION } from "~/branding";
import { isElectron } from "~/env";
import { isHostedStaticApp } from "~/hostedPairing";
import { DEFAULT_LOCALE } from "~/i18n/locales";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentSession } from "~/state/session";

const PREFETCH_DELAY_MS = 5_000;
const PARALLEL_DOWNLOADS = 2;

const BuildManifest = Schema.Record(
  Schema.String,
  Schema.Struct({
    file: Schema.String,
    css: Schema.optional(Schema.Array(Schema.String)),
    imports: Schema.optional(Schema.Array(Schema.String)),
  }),
);
const decodeBuildManifest = Schema.decodeUnknownPromise(BuildManifest);

const connectedServerVersionAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  const config = get(environmentSession.initialConfigValueAtom(environmentId));
  return config?.environment.serverVersion ?? null;
}).pipe(Atom.withLabel("web-connected-server-version"));

function startupFiles(manifest: typeof BuildManifest.Type, locale: string): ReadonlySet<string> {
  const files = new Set<string>();
  const pending = Object.keys(manifest).filter(
    (key) =>
      key === "index.html" ||
      key === "src/main.tsx" ||
      key.startsWith("src/routes/_chat.tsx") ||
      key.startsWith("src/routes/_chat.index.tsx"),
  );
  if (locale !== DEFAULT_LOCALE) pending.push(`src/i18n/translations/${locale}.json`);
  for (const key of pending) {
    const chunk = manifest[key];
    if (chunk === undefined || files.has(chunk.file)) continue;
    files.add(chunk.file);
    for (const file of chunk.css ?? []) files.add(file);
    pending.push(...(chunk.imports ?? []));
  }
  return files;
}

function savesData(): boolean {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return connection?.saveData === true;
}

async function prefetchStartupFiles(signal: AbortSignal): Promise<void> {
  const response = await fetch("/.vite/manifest.json", { cache: "no-store", signal });
  const manifest = await decodeBuildManifest(await response.json());
  const entry = manifest["index.html"]?.file;
  if (entry === undefined || document.querySelector(`script[src$="/${entry}"]`)) return;
  const files = startupFiles(manifest, getLocale()).values();
  const download = async () => {
    for (const file of files) {
      const asset = await fetch(`/${file}`, { priority: "low", signal });
      if (!asset.ok) throw new Error(`${file} answered ${asset.status}`);
      await asset.arrayBuffer();
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, download));
}

export function startUpdatePrefetch(): void {
  if (isElectron || isHostedStaticApp()) return;
  let readyVersion = APP_VERSION;
  let timer: number | undefined;
  let attempt: AbortController | undefined;
  appAtomRegistry.subscribe(
    connectedServerVersionAtom,
    (version) => {
      window.clearTimeout(timer);
      attempt?.abort();
      if (version === null || version === APP_VERSION || version === readyVersion) return;
      const { signal } = (attempt = new AbortController());
      timer = window.setTimeout(() => {
        if (savesData()) return;
        void prefetchStartupFiles(signal).then(
          () => {
            readyVersion = version;
          },
          () => undefined,
        );
      }, PREFETCH_DELAY_MS);
    },
    { immediate: true },
  );
}
