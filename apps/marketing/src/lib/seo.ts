import { GITHUB_REPOSITORY_URL, RELEASES_URL } from "./site";

export const SITE_TAGLINE = "An open-source desktop, web, and mobile interface for coding agents.";

export type JsonLd = Record<string, unknown>;

export const websiteJsonLd = (site: URL): JsonLd => ({
  "@type": "WebSite",
  name: "L3 Code",
  url: site.href,
});

export const softwareJsonLd = (description: string): JsonLd => ({
  "@type": "SoftwareApplication",
  name: "L3 Code",
  description,
  url: GITHUB_REPOSITORY_URL,
  downloadUrl: RELEASES_URL,
  applicationCategory: "DeveloperApplication",
  operatingSystem: "macOS, Linux",
  license: "https://opensource.org/license/mit",
  isAccessibleForFree: true,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  sameAs: [GITHUB_REPOSITORY_URL],
});

export const jsonLdGraph = (nodes: ReadonlyArray<JsonLd>): string =>
  // `<` is escaped so page text inside the graph can never close the script tag.
  JSON.stringify({ "@context": "https://schema.org", "@graph": nodes }).replace(/</g, "\\u003c");

// Indexable static pages. The 404 and the /95 easter egg stay out of the sitemap.
export const STATIC_PAGES = [
  { path: "/", priority: "1.0" },
  { path: "/download", priority: "0.9" },
  { path: "/legal", priority: "0.3" },
  { path: "/privacy-policy", priority: "0.3" },
  { path: "/security-policy", priority: "0.3" },
  { path: "/terms-of-service", priority: "0.3" },
] as const;
