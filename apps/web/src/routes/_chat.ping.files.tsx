import { createFileRoute } from "@tanstack/react-router";

import { PingFilesBrowser } from "../components/teamRelay/ping/PingFilesBrowser";

export const Route = createFileRoute("/_chat/ping/files")({
  component: PingFilesBrowser,
});
