import { useAtomValue } from "@effect/atom-react";
import {
  KIN_CACHE_DAILY_COPY,
  kinCacheDayLine,
  kinCacheLabel,
} from "@t3tools/client-runtime/kin/kinCacheDaily";
import { useMessages } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { kinClient, refreshKinCacheDays } from "../../kin/kinClient";
import { InlineButton } from "../ui/button";

const LINE = "text-xs leading-5 text-muted-foreground tabular-nums";

/** Kin's cache line for each selected host whose owner reads it here; nothing for anyone else. */
export function UsageKinCacheLines(props: {
  readonly environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
}) {
  return props.environments.map((environment) => (
    <KinCacheGate
      key={environment.environmentId}
      environmentId={environment.environmentId}
      label={props.environments.length > 1 ? environment.label : null}
    />
  ));
}

function KinCacheGate(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const allowed = useAtomValue(kinClient.cacheDaily.permissionAtom(props.environmentId));
  return allowed ? <KinCacheLines {...props} /> : null;
}

function KinCacheLines(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const messages = useMessages();
  const result = useAtomValue(
    kinClient.cacheDays({ environmentId: props.environmentId, input: {} }),
  );
  const days = Option.getOrNull(AsyncResult.value(result));
  const lines =
    days === null
      ? null
      : [
          kinCacheDayLine("today", days.day, messages),
          kinCacheDayLine("yesterday", days.before, messages),
        ];
  return (
    <section aria-label={props.label ?? undefined} className="flex flex-col">
      {props.label === null ? null : (
        <p className="text-xs leading-5 font-medium text-foreground">{props.label}</p>
      )}
      {lines !== null ? (
        lines.map((line) => (
          <p key={line.label} className={LINE}>
            <span className="text-foreground">{line.label}:</span> {line.body}
          </p>
        ))
      ) : AsyncResult.isFailure(result) ? (
        <p role="status" className={LINE}>
          {KIN_CACHE_DAILY_COPY.failed}{" "}
          <InlineButton tone="muted" onClick={() => refreshKinCacheDays(props.environmentId)}>
            {KIN_CACHE_DAILY_COPY.retry}
          </InlineButton>
        </p>
      ) : (
        // The two lines' height, held while the first read is out, so the page doesn't move.
        <div aria-busy className="flex flex-col">
          <p className={LINE}>
            <span className="text-foreground">{kinCacheLabel("today")}:</span>{" "}
            {KIN_CACHE_DAILY_COPY.reading}
          </p>
          <p className={LINE}>
            <span className="text-foreground">{kinCacheLabel("yesterday")}:</span>{" "}
            {KIN_CACHE_DAILY_COPY.reading}
          </p>
        </div>
      )}
    </section>
  );
}
