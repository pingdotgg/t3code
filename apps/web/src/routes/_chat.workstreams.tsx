import { createFileRoute } from "@tanstack/react-router";
import { WorkstreamPage } from "../mtalk/workstreams/Page";
export const Route = createFileRoute("/_chat/workstreams")({ component: WorkstreamPage });
