import { DESIGN_CATALOG_REPOSITORY } from "./DesignCatalogTypes.ts";

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Raw bytes of a repository file at `revision`: the form an agent fetches or an `<img>` loads. */
export const rawUrl = (revision: string, path: string) =>
  `https://raw.githubusercontent.com/${DESIGN_CATALOG_REPOSITORY}/${revision}/${encodePath(path)}`;

/** GitHub's page for a repository file. It plays a recording, which the raw URL serves as a download. */
export const blobUrl = (revision: string, path: string) =>
  `https://github.com/${DESIGN_CATALOG_REPOSITORY}/blob/${revision}/${encodePath(path)}`;

export const libraryPath = (file: string) => `library/${file}`;

export const entryGuidePath = (code: string) => `guides/references/${code}/DESIGN.md`;
