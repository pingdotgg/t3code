import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { I18n } from "../../i18n/I18n.ts";
import { Toast } from "../../ui/index.ts";
import { ArchivedSettings, ArchivedSettingsMessage, FetchArchive } from "./ArchivedSettings.ts";

const props = { serverSummary: null, projects: [], environmentId: null };
const thread = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

describe("ArchivedSettings", () => {
  it.effect("a failed unarchive is an error toast, as in apps/web, not a page alert", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ArchivedSettings, props);
      s.resolve(
        FetchArchive,
        ArchivedSettingsMessage.SucceededFetchArchive({ archive: { projects: [], threads: [] } }),
      )
        .shared(I18n, { locale: "en" })
        .send(
          ArchivedSettingsMessage.FailedRunArchivedThreadAction({
            thread,
            action: "unarchive",
            message: "Thread not found",
          }),
        )
        .sent(
          Toast.Owner,
          Toast.add({
            id: "archived-thread-action-env-1:thread-1",
            variant: "error",
            title: "Failed to unarchive thread",
            description: "Thread not found",
          }),
        );
      assert.isNull(s.model.error);
    }),
  );
});
