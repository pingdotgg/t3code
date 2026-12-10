const LINEAR_UPLOADS_HOST = "uploads.linear.app";

/**
 * A file uploaded into a Linear issue or comment. Linear serves it only to its API key, or with a
 * short-lived signature it keeps handing out after expiry, so the server fetches it instead.
 */
export function linearUploadMediaUrl(url: URL) {
  if (
    url.protocol !== "https:" ||
    url.hostname !== LINEAR_UPLOADS_HOST ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const fileName = segments.at(-1);
  if (
    segments.length < 2 ||
    fileName === undefined ||
    !segments.every((segment) => /^[\w-]+$/u.test(segment))
  ) {
    return null;
  }
  return { fetchUrl: `https://${LINEAR_UPLOADS_HOST}/${segments.join("/")}`, fileName };
}
