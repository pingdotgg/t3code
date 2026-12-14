import { createFileRoute } from "@tanstack/react-router";

import { ProductsPage } from "../moorage/products/ProductsPages";

export const Route = createFileRoute("/_chat/products/")({
  component: ProductsPage,
});
