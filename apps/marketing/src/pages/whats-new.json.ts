import type { APIRoute } from "astro";

import { buildWhatsNewManifest } from "../lib/whatsNew";

// Apps fetch this directly after an update to show the "what's new" dialog.
export const GET: APIRoute = () =>
  new Response(
    JSON.stringify(buildWhatsNewManifest(import.meta.glob("../whats-new/*.json", { eager: true }))),
    { headers: { "Content-Type": "application/json" } },
  );
