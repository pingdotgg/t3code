import type { APIRoute } from "astro";

import {
  DEFAULT_LOCALE,
  isLocalizedPath,
  LOCALES,
  type LocalizedPath,
  localizedHref,
} from "../i18n/locales";
import { STATIC_PAGES } from "../lib/seo";

// Each localized URL lists every translation plus x-default, as Google's sitemap hreflang format asks.
const alternateLinks = (path: LocalizedPath, site: URL) =>
  [
    ...LOCALES.map((entry) => ({ hreflang: entry.code, href: localizedHref(entry.code, path) })),
    { hreflang: "x-default", href: localizedHref(DEFAULT_LOCALE, path) },
  ]
    .map(
      (entry) =>
        `    <xhtml:link rel="alternate" hreflang="${entry.hreflang}" href="${new URL(entry.href, site).href}"/>`,
    )
    .join("\n");

export const GET: APIRoute = ({ site }) => {
  const urls = site
    ? STATIC_PAGES.flatMap((page) => {
        const path = page.path;
        if (!isLocalizedPath(path)) {
          return [
            `  <url><loc>${new URL(path, site).href}</loc><priority>${page.priority}</priority></url>`,
          ];
        }
        const alternates = alternateLinks(path, site);
        return LOCALES.map(
          (entry) =>
            `  <url>\n    <loc>${new URL(localizedHref(entry.code, path), site).href}</loc>\n    <priority>${page.priority}</priority>\n${alternates}\n  </url>`,
        );
      })
    : [];
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urls.join("\n")}
</urlset>
`;
  return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8" } });
};
