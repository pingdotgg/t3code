import { createFileRoute } from "@tanstack/react-router";
import { useComms } from "../components/comms/CommsPage";
import { PingDirectory } from "../components/teamRelay/ping/PingDirectory";
function DirectoryRoute() {
  const { environmentId } = useComms();
  return <PingDirectory environmentId={environmentId} />;
}

export const Route = createFileRoute("/_chat/ping/directory")({ component: DirectoryRoute });
