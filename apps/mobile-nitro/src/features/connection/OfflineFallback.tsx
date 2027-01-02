import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";

import { environmentPresentations } from "../../state/environments.ts";
import {
  type ConnectionNoticeResource,
  EnvironmentConnectionNotice,
} from "../../ui/EnvironmentConnectionNotice.tsx";
import { reconnectEnvironment } from "../settings/environmentActions.ts";

/** Says the environment is away, with Retry, in place of `children`: a loading or failed state. */
export function OfflineFallback(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: ConnectionNoticeResource;
  readonly children: ReactNode;
}) {
  const { environmentId } = props;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  if (presentation === null || presentation.connection.phase === "connected") return props.children;
  return (
    <EnvironmentConnectionNotice
      environmentId={environmentId}
      environmentLabel={presentation.entry.target.label}
      connection={presentation.connection}
      resource={props.resource}
      onRetry={() => reconnectEnvironment(environmentId)}
    />
  );
}
