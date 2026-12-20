export interface ExternalLinkLabel {
  readonly label: string;
  /** Whose icon to show. Never the link's own host, which can name a private workspace. */
  readonly iconHost: string;
}

interface LinkService {
  readonly host: RegExp;
  readonly iconHost: string;
  /** Null when the label would drop a part of the URL that a reader can use. */
  readonly label: (url: URL) => string | null;
}

const MAX_URL_LENGTH = 2048;

function githubLabel({ pathname, search, hash }: URL): string | null {
  // A comment, a tab or a file keeps its URL: `owner/repo#1` would hide which one it is.
  if (search || hash) return null;
  const [, repository, kind, id] =
    /^\/([^/]+\/[^/]+)(?:\/(pull|issues|discussions|commit)\/([^/]+))?\/?$/.exec(pathname) ?? [];
  if (!repository) return null;
  if (!kind || !id) return repository;
  if (kind === "commit") {
    return /^[0-9a-f]{7,40}$/i.test(id) ? `${repository}@${id.slice(0, 7)}` : null;
  }
  return /^\d+$/.test(id) ? `${repository}#${id}` : null;
}

const GOOGLE_EDITORS: Readonly<Record<string, string>> = {
  document: "Google Docs",
  spreadsheets: "Google Sheets",
  presentation: "Google Slides",
  forms: "Google Forms",
};

const titleFromSlug = (slug: string) =>
  decodeURIComponent(slug)
    .replace(/[-\s]+/g, " ")
    .trim();

const LINK_SERVICES: ReadonlyArray<LinkService> = [
  { host: /^(?:www\.)?github\.com$/, iconHost: "github.com", label: githubLabel },
  {
    host: /^linear\.app$/,
    iconHost: "linear.app",
    label: ({ pathname, hash }) =>
      hash
        ? null
        : (/^\/[^/]+\/issue\/([a-z0-9]+-\d+)(?:\/[^/]*)?\/?$/i.exec(pathname)?.[1]?.toUpperCase() ??
          null),
  },
  {
    // Slack URLs hold only ids, so the workspace is all there is to show.
    host: /^[a-z0-9-]+(?:\.enterprise)?\.slack\.com$/,
    iconHost: "slack.com",
    label: ({ hostname, pathname }) =>
      /^\/archives\/[A-Z0-9]+(?:\/p\d+)?\/?$/.test(pathname)
        ? `Slack · ${hostname.slice(0, hostname.indexOf("."))}`
        : null,
  },
  {
    host: /^(?:www\.)?notion\.so$|^[a-z0-9-]+\.notion\.site$/,
    iconHost: "www.notion.so",
    label: ({ pathname }) => {
      const page = /^\/(?:[^/]+\/)?(?:([^/]+)-)?[0-9a-f]{32}\/?$/i.exec(pathname);
      return page && (titleFromSlug(page[1] ?? "") || "Notion");
    },
  },
  {
    host: /^(?:www\.)?figma\.com$/,
    iconHost: "www.figma.com",
    label: ({ pathname }) => {
      const file = /^\/(?:file|design|board|slides|proto|make)\/[a-z0-9]+(?:\/([^/]*))?\/?$/i.exec(
        pathname,
      );
      return file && (titleFromSlug(file[1] ?? "") || "Figma");
    },
  },
  {
    host: /^docs\.google\.com$/,
    iconHost: "docs.google.com",
    label: ({ pathname }) =>
      GOOGLE_EDITORS[/^\/([a-z]+)\/(?:u\/\d+\/)?d\/[^/]/.exec(pathname)?.[1] ?? ""] ?? null,
  },
];

/**
 * A short label for a link to a known service, read from the URL alone so that naming a link
 * never sends a request. Null for every other URL, which is shown as written.
 */
export function externalLinkLabel(href: string): ExternalLinkLabel | null {
  if (href.length > MAX_URL_LENGTH || !/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (url.username || url.password || url.port) return null;
    const service = LINK_SERVICES.find(({ host }) => host.test(url.hostname));
    const label = service?.label(url);
    // Invisible and text-direction characters in a title could disguise what is shown.
    if (!service || !label || /\p{C}/u.test(label)) return null;
    return { label, iconHost: service.iconHost };
  } catch {
    return null;
  }
}
