// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { createFileRoute } from "@tanstack/react-router";
import { InfinityCanvas } from "../components/infinity/InfinityCanvas";
export const Route = createFileRoute("/_chat/infinity")({ component: InfinityCanvas });
