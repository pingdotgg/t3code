import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { desktopAssetDownloadDedupeKey } from "./desktopAssetDownload";

const environmentId = "env-1" as EnvironmentId;

describe("desktopAssetDownloadDedupeKey", () => {
  it("does not collide different tool-output-image or app-path resources", () => {
    const firstImage = desktopAssetDownloadDedupeKey(environmentId, {
      _tag: "tool-output-image",
      threadId: "thread-1" as ThreadId,
      itemId: "item-1" as TurnItemId,
      index: 0,
    });
    const secondImage = desktopAssetDownloadDedupeKey(environmentId, {
      _tag: "tool-output-image",
      threadId: "thread-1" as ThreadId,
      itemId: "item-1" as TurnItemId,
      index: 1,
    });
    expect(firstImage).not.toBe(secondImage);

    const firstApp = desktopAssetDownloadDedupeKey(environmentId, {
      _tag: "native-app-icon",
      app: { _tag: "app-path", path: "/Applications/One.app" },
    });
    const secondApp = desktopAssetDownloadDedupeKey(environmentId, {
      _tag: "native-app-icon",
      app: { _tag: "app-path", path: "/Applications/Two.app" },
    });
    expect(firstApp).not.toBe(secondApp);
  });
});
