import { createFileRoute } from "@tanstack/react-router";

import { WrappedPage } from "../components/wrapped/WrappedPage";
import { markWrappedOpened } from "../state/wrappedNotice";

export const Route = createFileRoute("/wrapped")({
  onEnter: markWrappedOpened,
  component: WrappedPage,
});
