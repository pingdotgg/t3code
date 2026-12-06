import type { APIRoute } from "astro";

import { buildL3ProjectFileJsonSchema } from "@l3tools/shared/l3ProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildL3ProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
