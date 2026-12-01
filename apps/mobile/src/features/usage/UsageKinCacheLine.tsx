import { useAtomValue } from "@effect/atom-react";
import {
  KIN_CACHE_DAILY_COPY,
  kinCacheDayBreakdown,
  kinCacheDayLine,
  kinCacheLabel,
} from "@t3tools/client-runtime/kin/kinCacheDaily";
import { useMessages } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { kinClient, refreshKinCacheDays } from "../chats/state/kinClient";

const LINE = "text-sm leading-5 text-foreground-muted";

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

function DayLine(props: { readonly label: string; readonly body: string }) {
  return (
    <Text className={LINE}>
      <Text className="text-sm leading-5 text-foreground">{props.label}:</Text> {props.body}
    </Text>
  );
}

/** Up to a score of kinds a day, so they wait behind one line and keep the screen put. */
function DayKinds(props: { readonly kinds: ReturnType<typeof kinCacheDayBreakdown> }) {
  const [open, setOpen] = useState(false);
  if (props.kinds.length === 0) return null;
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={12}
        className="self-start active:opacity-60"
        onPress={() => setOpen((current) => !current)}
      >
        <Text className={`${LINE} font-medium`}>{KIN_CACHE_DAILY_COPY.byKind}</Text>
      </Pressable>
      {open ? (
        <View className="gap-1 pl-3">
          {props.kinds.map((kind) => (
            <DayLine key={kind.label} label={kind.label} body={kind.body} />
          ))}
        </View>
      ) : null}
    </View>
  );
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
  const failed = days === null && AsyncResult.isFailure(result);
  return (
    <View className="gap-1">
      {props.label === null ? null : (
        <Text className="text-sm leading-5 font-medium text-foreground">{props.label}</Text>
      )}
      {days !== null ? (
        [
          { ...kinCacheDayLine("today", days.day, messages), figure: days.day },
          { ...kinCacheDayLine("yesterday", days.before, messages), figure: days.before },
        ].map((line) => (
          <View key={line.label} className="gap-1">
            <DayLine label={line.label} body={line.body} />
            <DayKinds kinds={kinCacheDayBreakdown(line.figure, messages)} />
          </View>
        ))
      ) : failed ? (
        <View className="flex-row flex-wrap items-center gap-3">
          <Text className={LINE}>{KIN_CACHE_DAILY_COPY.failed}</Text>
          <Button
            tone="secondary"
            size="compact"
            label={KIN_CACHE_DAILY_COPY.retry}
            onPress={() => refreshKinCacheDays(props.environmentId)}
          />
        </View>
      ) : (
        // The two lines' height, held while the first read is out, so the screen doesn't move.
        <View accessibilityState={{ busy: true }} className="gap-1">
          <DayLine label={kinCacheLabel("today")} body={KIN_CACHE_DAILY_COPY.reading} />
          <DayLine label={kinCacheLabel("yesterday")} body={KIN_CACHE_DAILY_COPY.reading} />
        </View>
      )}
    </View>
  );
}
