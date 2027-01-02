import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, it } from "@effect/vitest";
import * as Story from "effect/ui/testing/Story";

import { Toast } from "../../../ui/index.ts";
import { CLIENT_VERSION, OutdatedMessage, OutdatedServerUpdateAction } from "./ServerUpdate.ts";

const environmentId = EnvironmentId.make("studio");

describe("OutdatedServerUpdateAction", () => {
  it("says it reconnected only when the machine was switched on, as apps/web (#50717)", () => {
    const updated = (switchedOn: boolean) => {
      const s = Story.start(OutdatedServerUpdateAction, {
        environmentId,
        label: "Studio",
        switchedOn,
      });
      s.keepPending("update").keepPending("fromVersion");
      return s.send(OutdatedMessage.CompletedUpdate({ outcome: { _tag: "Updated" } }));
    };
    const toast = { id: `server-update:${environmentId}`, variant: "success" as const };
    updated(true).sent(
      Toast.Owner,
      Toast.add({
        ...toast,
        title: "Studio server updated",
        description: `Reconnected on t3@${CLIENT_VERSION}.`,
      }),
    );
    updated(false).sent(Toast.Owner, Toast.add({ ...toast, title: "Studio server updated" }));
  });
});
