import { createFileRoute } from "@tanstack/react-router";

import { FactoryPage } from "../factory/FactoryPage";

export const Route = createFileRoute("/_chat/factory")({ component: FactoryPage });
