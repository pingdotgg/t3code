import { useGT } from "gt-react";

import { EmptyState } from "../components/ui/empty-state";
import { ExtensionHostProvider, useExtensionAvailable } from "./ExtensionHostProvider";
import { extensionRouteForPath } from "./webExtension";

/** One route of the build extension, as a page or in a split pane. */
export function ExtensionRouteView({
  pathname,
  placement,
}: {
  readonly pathname: string;
  readonly placement: "page" | "pane";
}) {
  const gt = useGT();
  const available = useExtensionAvailable();
  const match = extensionRouteForPath(pathname);
  if (!available || match === null) {
    return <EmptyState title={gt`This page isn't available here.`} />;
  }
  const RouteComponent = match.route.component;
  return (
    <ExtensionHostProvider>
      <RouteComponent params={match.params} placement={placement} />
    </ExtensionHostProvider>
  );
}
