import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { MessageSquareTextIcon } from "lucide-react";
import { expect, it } from "vite-plus/test";

import { pingViewsOn } from "./pingViews";

it("gives a page the place of its sidebar shortcut only while its flag is on", () => {
  const page = { icon: MessageSquareTextIcon, label: "", to: "/ping/chat" } as const;
  const pages = [
    { ...page, id: "threads", feature: "threads", replaces: "threads" },
    { ...page, id: "later", feature: "later", replaces: "saved" },
  ] as const;
  const shown = (threads: boolean) => {
    const pingFeatures = { ...DEFAULT_SERVER_SETTINGS.pingFeatures, threads };
    const settings = { ...DEFAULT_SERVER_SETTINGS, pingFeatures };
    const { views, replaced } = pingViewsOn({ settings }, pages);
    return { views: views.map(({ id }) => id), replaced: [...replaced] };
  };
  expect(shown(true)).toEqual({ views: ["threads"], replaced: ["threads"] });
  expect(shown(false)).toEqual({ views: [], replaced: [] });
});
