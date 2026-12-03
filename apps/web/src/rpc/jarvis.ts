import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

export const jarvisTodayAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:jarvis:today",
    tag: WS_METHODS.jarvisSubscribeToday,
  },
);

export const startJarvisToday = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:jarvis:start-today",
  tag: WS_METHODS.jarvisStartToday,
});
