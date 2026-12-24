import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useId } from "react";
import {
  resolveOfficialAcpRegistryIconUrl,
  officialAcpRegistryIconUrlForAgentId,
} from "@t3tools/contracts/acpRegistry";

import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { ACPRegistryIcon } from "../Icons";

const ACP_REGISTRY_ICON_CACHE = "t3-acp-registry-icons-v1";
const MAX_ICON_BYTES = 512 * 1_024;
const inFlightIcons = new Map<string, Promise<Blob>>();

export { officialAcpRegistryIconUrlForAgentId, resolveOfficialAcpRegistryIconUrl };

async function checkedIconBlob(response: Response): Promise<Blob> {
  if (!response.ok || response.redirected) throw new Error("ACP registry icon request failed.");
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim() ?? "";
  if (!contentType.startsWith("image/")) throw new Error("ACP registry icon was not an image.");
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_ICON_BYTES) {
    throw new Error("ACP registry icon was too large.");
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_ICON_BYTES) throw new Error("ACP registry icon was too large.");
  return new Blob([bytes], { type: contentType });
}

function loadCachedAcpRegistryIcon(iconUrl: string): Promise<Blob> {
  if (resolveOfficialAcpRegistryIconUrl(iconUrl) !== iconUrl) {
    return Promise.reject(new Error("ACP registry icon URL was not allowed."));
  }
  const pending = inFlightIcons.get(iconUrl);
  if (pending) return pending;
  const load = (async () => {
    let cache: Cache | null = null;
    if (typeof caches !== "undefined") {
      try {
        cache = await caches.open(ACP_REGISTRY_ICON_CACHE);
      } catch {
        // Privacy modes may expose CacheStorage but reject access; icons still load from the allowlisted CDN.
      }
    }
    if (cache !== null) {
      try {
        const cached = await cache.match(iconUrl);
        if (cached) return await checkedIconBlob(cached);
      } catch {}
    }

    const response = await fetch(iconUrl, {
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    const clone = response.clone();
    const blob = await checkedIconBlob(response);
    await cache?.put(iconUrl, clone).catch(() => undefined);
    return blob;
  })();
  inFlightIcons.set(iconUrl, load);
  void load.then(
    () => inFlightIcons.delete(iconUrl),
    () => inFlightIcons.delete(iconUrl),
  );
  return load;
}

// Falls back to the raw allowlisted URL: the CDN sends no CORS headers, so the fetch is often
// blocked where a native <img> loads. Resolves once the image has loaded (null when it cannot) and
// holds on to it, so an icon drawn while the atom is mounted paints with its first frame.
const acpRegistryIconSourceAtom = Atom.family((iconUrl: string) =>
  Atom.make((get) => {
    let disposed = false;
    let objectUrl: string | null = null;
    const image = new Image();
    image.referrerPolicy = "no-referrer";
    get.addFinalizer(() => {
      disposed = true;
      image.src = "";
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    });
    return Effect.promise(async () => {
      const blob = await loadCachedAcpRegistryIcon(iconUrl).catch(() => null);
      if (disposed) return null;
      if (blob !== null) objectUrl = URL.createObjectURL(blob);
      const source = objectUrl ?? iconUrl;
      return new Promise<string | null>((resolve) => {
        image.addEventListener("load", () => resolve(source));
        image.addEventListener("error", () => resolve(null));
        image.src = source;
      });
    });
  }).pipe(Atom.withLabel(`acp-registry-icon:${iconUrl}`)),
);

const whenIdle = () =>
  new Promise<unknown>((resolve) =>
    // Safari has no requestIdleCallback.
    typeof requestIdleCallback === "function"
      ? requestIdleCallback(resolve, { timeout: 3_000 })
      : setTimeout(resolve, 1_000),
  );

/** Loads the icon once the page is idle and keeps it for the life of the page. */
export async function preloadAcpRegistryIcon(iconUrl: string): Promise<void> {
  await whenIdle();
  const atom = acpRegistryIconSourceAtom(iconUrl);
  const release = appAtomRegistry.mount(atom);
  const source = await Effect.runPromise(AtomRegistry.getResult(appAtomRegistry, atom));
  if (source !== null) return;
  release();
  throw new Error("ACP registry icon could not be loaded.");
}

const NO_ICON_SOURCE_ATOM = Atom.make(AsyncResult.initial<string | null>());

export function AcpRegistryAgentIcon({
  icon,
  className,
  fallbackClassName,
}: {
  readonly icon: string | null;
  readonly className?: string;
  readonly fallbackClassName?: string;
}) {
  const colorFilterId = useId();
  const iconUrl = resolveOfficialAcpRegistryIconUrl(icon);
  const source = AsyncResult.getOrElse(
    useAtomValue(iconUrl === null ? NO_ICON_SOURCE_ATOM : acpRegistryIconSourceAtom(iconUrl)),
    () => null,
  );
  return (
    <span
      aria-hidden
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground",
        className,
      )}
    >
      {/* Recolor alpha because external images cannot inherit currentColor; local SVG filters work despite
       * CDN mask CORS restrictions. */}
      <svg aria-hidden className="pointer-events-none absolute size-0" focusable="false">
        <defs>
          <filter id={colorFilterId} colorInterpolationFilters="sRGB">
            <feFlood floodColor="currentColor" />
            <feComposite in2="SourceAlpha" operator="in" />
          </filter>
        </defs>
      </svg>
      {source === null ? (
        <ACPRegistryIcon
          className={cn("size-4", fallbackClassName)}
          data-slot="acp-icon-fallback"
        />
      ) : (
        <img
          alt=""
          className="size-full object-contain"
          style={{ filter: `url(#${colorFilterId})` }}
          decoding="sync"
          referrerPolicy="no-referrer"
          src={source}
        />
      )}
    </span>
  );
}
