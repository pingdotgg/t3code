// J4 Code Nitro's bundler plugin, which `rebrand.ts source` adds to apps/mobile-nitro/app.json.
// It renames the product in every bundled module (app, workspace packages and apps/mobile's
// translation catalogs), and fails the build if a T3 mark or T3 Connect's hosted config would ship.
//
// Nitro's gt-i18n hashes `msg("…")` text at runtime, so a message whose own text names the product
// falls back to English; `${{ product: "T3 Code" }}` values keep their translations.

const PRODUCT_NAME = /(?<!Written by )T3 Code/g;
const NEW_NAME = "J4 Code";
const FORBIDDEN = [
  // The T3 mark's path.
  "M33.4509",
  // T3 Connect: the Clerk instance, its publishable key and the hosted relay.
  "clerk.t3.codes",
  "pk_live_Y2xlcmsudDMuY29kZXMk",
  "relay.t3.codes",
];

export default function rebrandNitro() {
  return {
    name: "j4-rebrand-nitro",
    transform(code: string, id: string) {
      for (const needle of FORBIDDEN) {
        if (code.includes(needle)) {
          throw new Error(
            `fork/nitro-rebrand-bundler.ts: "${needle}" is in ${id}; teach rebrand.ts to remove it`,
          );
        }
      }
      if (!code.includes("T3 Code")) return null;
      // Same length, so the module's source positions stay valid.
      return { code: code.replace(PRODUCT_NAME, NEW_NAME), map: null };
    },
  };
}
