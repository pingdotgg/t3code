const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "svg",
  "ico",
]);
const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);
const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "json",
  "py",
  "rs",
  "go",
  "sh",
  "yml",
  "yaml",
  "toml",
  "css",
  "html",
]);

export const fileExtension = (path: string) => {
  const name = path.split("/").at(-1) ?? path;
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

export const fileName = (path: string) => path.split("/").at(-1) ?? path;
export const fileFolder = (path: string) => path.split("/").slice(0, -1).join("/");

export const isImagePath = (path: string) => IMAGE_EXTENSIONS.has(fileExtension(path));
export const isMarkdownPath = (path: string) => MARKDOWN_EXTENSIONS.has(fileExtension(path));

export function driveFileKind(path: string): "image" | "text" | "code" | "other" {
  const extension = fileExtension(path);
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (MARKDOWN_EXTENSIONS.has(extension) || extension === "txt") return "text";
  if (CODE_EXTENSIONS.has(extension)) return "code";
  return "other";
}

/** Reads a picked or dropped file as base64 for `drive.writeFile`. */
export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result.slice(result.indexOf(",") + 1));
    });
    reader.addEventListener("error", () => reject(reader.error));
    reader.readAsDataURL(file);
  });
}

/** Keeps a typed name inside its scope: no leading slash, no `..`, forward slashes only. */
export function cleanDrivePath(raw: string): string | null {
  const segments = raw
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  return segments.join("/");
}
