import { expect, it } from "vite-plus/test";

import { resolveModulePreloads } from "../vite/modulePreload";

it("preloads the chat layout and ChatView without queuing the whole chat graph", () => {
  const layout = "assets/_chat-abc.js";
  const chat = "assets/ChatView-def.js";
  const deps = [layout, "assets/ReadOnlyThreadTimeline-ghi.js", chat, "assets/ChatMarkdown-jkl.js"];

  expect(resolveModulePreloads(layout, deps)).toEqual([layout, chat]);
  expect(resolveModulePreloads("assets/_chat.settings-abc.js", deps)).toEqual(deps);
});
