import { ScopedThreadRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as BackgroundTask from "expo-background-task";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { AppState } from "react-native";

import { supportsAgentAwarenessPush } from "../features/agent-awareness/capabilities";
import { canAccessStartupData } from "../lib/protectedData";
import { refreshInBackground } from "./background-refresh";

const PUSH = "t3.agent-notification";
const SCHEDULED = "t3.environment-refresh";
const decodeTarget = Schema.decodeUnknownOption(ScopedThreadRef);
const decodeJsonTarget = Schema.decodeUnknownOption(Schema.fromJsonString(ScopedThreadRef));

const { NewData, NoData, Failed } = Notifications.BackgroundNotificationTaskResult;
TaskManager.defineTask<Notifications.NotificationTaskPayload>(PUSH, async ({ data, error }) => {
  if (error) return Failed;
  if (AppState.currentState === "active" || !data || !("data" in data) || !data.data) return NoData;
  // Expo passes the APNs body both as an object and as serialized dataString.
  const ref =
    Option.getOrNull(decodeTarget(data.data.body)) ??
    Option.getOrNull(decodeJsonTarget(data.data.dataString));
  if (!ref || !(await canAccessStartupData())) return NoData;
  return Effect.runPromise(
    refreshInBackground(ref).pipe(
      Effect.match({
        onSuccess: (updated) => (updated ? NewData : NoData),
        onFailure: () => Failed,
      }),
    ),
  );
});

TaskManager.defineTask(SCHEDULED, async ({ error }) => {
  if (error) return BackgroundTask.BackgroundTaskResult.Failed;
  if (AppState.currentState === "active" || !(await canAccessStartupData())) {
    return BackgroundTask.BackgroundTaskResult.Success;
  }
  const controller = new AbortController();
  const subscription = BackgroundTask.addExpirationListener(() => controller.abort());
  try {
    const result = await Effect.runPromiseExit(refreshInBackground(null), {
      signal: controller.signal,
    });
    return result._tag === "Success"
      ? BackgroundTask.BackgroundTaskResult.Success
      : BackgroundTask.BackgroundTaskResult.Failed;
  } finally {
    subscription.remove();
  }
});

if (supportsAgentAwarenessPush()) {
  void Notifications.registerTaskAsync(PUSH).catch((error: unknown) =>
    console.warn("Could not register background notification handling.", error),
  );
}
void BackgroundTask.registerTaskAsync(SCHEDULED, { minimumInterval: 30 }).catch((error: unknown) =>
  console.warn("Could not register background refresh.", error),
);
