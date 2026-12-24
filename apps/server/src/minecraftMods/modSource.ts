/** Where a mod the user named comes from. */
export type ModSource =
  | { readonly kind: "modrinth"; readonly project: string; readonly version: string | null }
  | {
      readonly kind: "github";
      readonly owner: string;
      readonly repo: string;
      readonly tag: string | null;
    }
  | { readonly kind: "download"; readonly url: string }
  | { readonly kind: "path"; readonly path: string };

const isWithin = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

function parseUrl(url: URL): ModSource | "curseforge" | null {
  if (url.protocol !== "https:") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (isWithin(url.hostname, "curseforge.com")) return "curseforge";
  if (url.hostname === "modrinth.com" || url.hostname === "www.modrinth.com") {
    const [type, project, versions, version] = parts;
    if (type !== "mod" && type !== "project") return null;
    return project === undefined
      ? null
      : {
          kind: "modrinth",
          project: decodeURIComponent(project),
          version:
            versions === "version" && version !== undefined ? decodeURIComponent(version) : null,
        };
  }
  if (url.hostname === "github.com" || url.hostname === "www.github.com") {
    const [owner, repo, section, action, ...rest] = parts;
    if (owner === undefined || repo === undefined) return null;
    if (section === "releases" && action === "download") return { kind: "download", url: url.href };
    if (section === "blob" || section === "raw") {
      return url.pathname.endsWith(".jar")
        ? { kind: "download", url: url.href.replace("/blob/", "/raw/") }
        : null;
    }
    return {
      kind: "github",
      owner,
      repo: repo.replace(/\.git$/, ""),
      tag:
        section === "releases" && action === "tag" && rest.length > 0
          ? decodeURIComponent(rest.join("/"))
          : null,
    };
  }
  return { kind: "download", url: url.href };
}

/** `curseforge` is its own answer: the link is fine, but the site refuses automatic downloads. */
export function parseModSource(input: string): ModSource | "curseforge" | null {
  const text = input.trim();
  if (/^(?:~?[/\\]|~$|[a-zA-Z]:[/\\])/.test(text)) return { kind: "path", path: text };
  try {
    if (/^https?:\/\//i.test(text)) return parseUrl(new URL(text));
    if (/^(?:www\.)?(?:modrinth\.com|github\.com|curseforge\.com)\//i.test(text)) {
      return parseUrl(new URL(`https://${text}`));
    }
  } catch {
    return null;
  }
  // Modrinth's own rule for project slugs.
  return /^[\w!@$()`.+,"\-']{3,64}$/.test(text)
    ? { kind: "modrinth", project: text, version: null }
    : null;
}
