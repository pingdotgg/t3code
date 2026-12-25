// Apart from the schemas, so the page a share link opens can stay a few kilobytes.

/** The page a link opens. The credential is in the hash, which browsers never send or log. */
export const SHARED_ARTIFACT_PAGE_PATH = "/shared";

export const SHARED_ARTIFACT_ROUTE = "/api/shared/artifact";
/** The file's bytes, always as a download, so no file runs as a page on this address. */
export const SHARED_ARTIFACT_FILE_ROUTE = "/api/shared/artifact/file";
