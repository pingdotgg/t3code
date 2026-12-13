import { createFileRoute } from "@tanstack/react-router";

import { ProductsSettings } from "../moorage/products/ProductsSettings";

export const Route = createFileRoute("/_chat/settings/products")({ component: ProductsSettings });
