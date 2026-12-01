import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { APIRoute, GetStaticPaths } from "astro";

// Astro runs from apps/marketing, the same root the docs collection resolves against.
const IMAGES_DIR = NodePath.resolve("../../docs/user/images");

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export const getStaticPaths: GetStaticPaths = async () => {
  const files = await NodeFSP.readdir(IMAGES_DIR).catch(() => []);
  return files
    .filter((file) => NodePath.extname(file) in CONTENT_TYPES)
    .map((file) => ({ params: { file } }));
};

export const GET: APIRoute = async ({ params }) => {
  const file = String(params.file);
  const body = await NodeFSP.readFile(NodePath.join(IMAGES_DIR, file));
  return new Response(body, {
    headers: { "Content-Type": CONTENT_TYPES[NodePath.extname(file)]! },
  });
};
