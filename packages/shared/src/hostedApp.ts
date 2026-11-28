import {
  resolveProductConfig,
  toPublicProductConfig,
  type PublicProductConfig,
} from "./productConfig.ts";

declare const __T3CODE_BUILD_PRODUCT_CONFIG__: PublicProductConfig | undefined;

/** Builds define the resolved config; an unbuilt source tree has no hosted Web or Connect. */
const publicProductConfig: PublicProductConfig =
  typeof __T3CODE_BUILD_PRODUCT_CONFIG__ === "undefined"
    ? toPublicProductConfig(resolveProductConfig({}))
    : __T3CODE_BUILD_PRODUCT_CONFIG__;

export const hostedWeb = publicProductConfig.hostedWeb;
export const hostedAppGenerateOrigin = publicProductConfig.links.generate;
export const hostedAppLinkOrigins = publicProductConfig.links.accept;
export const hostedAppAuthOrigins = publicProductConfig.links.authReturn;
