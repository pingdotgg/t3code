import { readProjectSearch } from "../products/projectSearch";

/** The app's own address of a Work Item or an artifact, as a message links it. */
export type AddressMention =
  | {
      readonly type: "address";
      readonly slug: string;
      readonly href: string;
      readonly item: number;
    }
  | {
      readonly type: "artifact";
      readonly slug: string;
      readonly href: string;
      readonly number: number;
      readonly env: string | undefined;
    };

const searchValue = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

const decoded = (raw: string) => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
};

/** `href` when it is relative or on the page's own origin. Never throws: it runs while rendering. */
export function readAddress(
  href: string,
  page: Pick<Location, "href" | "protocol" | "host">,
): AddressMention | null {
  if (!href.includes("/products/")) return null;
  let url: URL;
  try {
    url = new URL(href, page.href);
  } catch {
    return null;
  }
  // Scheme and host rather than `origin`, which is "null" on the desktop app's `t3code:` scheme.
  if (url.protocol !== page.protocol || url.host !== page.host) return null;
  const [, raw] = /^\/products\/([^/]+)\/?$/.exec(url.pathname) ?? [];
  const slug = raw === undefined ? undefined : decoded(raw);
  if (slug === undefined) return null;
  const search = readProjectSearch(
    Object.fromEntries([...url.searchParams].map(([key, value]) => [key, searchValue(value)])),
  );
  if (search.view === "artifacts")
    return search.artifact === undefined
      ? null
      : { type: "artifact", slug, href, number: search.artifact, env: search.env };
  return search.item === undefined ? null : { type: "address", slug, href, item: search.item };
}
