/**
 * Resolves a file reference inside a model (a glTF buffer or image, an OBJ `mtllib`, an MTL
 * texture) against the referencing file's workspace-relative path. glTF references are
 * percent-encoded URIs; OBJ and MTL paths are literal. Returns null for anything that is not a
 * plain relative path inside the workspace: URLs, absolute paths, and `..` past the root.
 */
export function resolveModelCompanionPath(
  fromPath: string,
  reference: string,
  encoding: "uri" | "literal",
): string | null {
  let uri = reference.trim();
  if (!uri || uri.includes("\0")) return null;
  if (encoding === "uri" && /%[0-9a-f]{2}/i.test(uri)) {
    try {
      uri = decodeURIComponent(uri);
    } catch {
      return null;
    }
  }
  uri = uri.replaceAll("\\", "/");
  if (/^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith("/")) return null;
  const segments = fromPath.replaceAll("\\", "/").split("/").slice(0, -1);
  if (segments.some((segment) => segment === "..")) return null;
  for (const segment of uri.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  const resolved = segments.filter((segment) => segment !== "" && segment !== ".").join("/");
  return resolved || null;
}
