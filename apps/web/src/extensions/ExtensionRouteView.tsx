import { useGT } from "gt-react";

import { EmptyState } from "../components/ui/empty-state";
import { ExtensionHostProvider, useExtensionAvailable } from "./ExtensionHostProvider";
import { extensionRouteForPath, useWebExtension } from "./webExtension";

/** One route of the extension, as a page or in a split pane. */
export function ExtensionRouteView({
  pathname,
  placement,
}: {
  readonly pathname: string;
  readonly placement: "page" | "pane";
}) {
  const gt = useGT();
  const available = useExtensionAvailable();
  const match = extensionRouteForPath(pathname, useWebExtension());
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
