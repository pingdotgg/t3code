import { createFileRoute } from "@tanstack/react-router";

import { ProductsSettings } from "../moorage/products/ProductsSettings";

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export const Route = createFileRoute("/_chat/settings/products")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { product?: string | undefined; productProject?: string | undefined } => ({
    product: text(raw.product),
    productProject: text(raw.productProject),
  }),
  component: ProductsSettings,
});
