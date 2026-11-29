/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Spreadsheet paste keeps its table and image link through sending",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("table-paste");
    const thread = await t3.thread({ project, title: "Spreadsheet paste", messages: ["first"] });
    await t3.open(thread);
    await screen.getByText("first fixture turn complete").waitFor();
    await screen.getByRole("textbox").tap();
    await browser.evaluate(() => {
      const editor = document.activeElement;
      if (!(editor instanceof HTMLElement)) throw new Error("Composer is not focused");
      const clipboardData = new DataTransfer();
      clipboardData.setData(
        "text/plain",
        "功能模块\t问题描述\t截图\t状态\n工单中心\t无法添加附件\timage\t处理中\n原图片\t没有图片网址\tscreenshot\t附件",
      );
      clipboardData.setData(
        "text/html",
        '<table><tr><td>功能模块</td><td>问题描述</td><td>截图</td><td>状态</td></tr><tr><td>工单中心</td><td>无法添加附件</td><td><img src="https://example.com/issue.png"></td><td>处理中</td></tr><tr><td>原图片</td><td>没有图片网址</td><td><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAD0lEQVR4AQEEAPv/AP8AAAMBAQCNHeWCAAAAAElFTkSuQmCC" alt="screenshot"></td><td>附件</td></tr></table>',
      );
      const bytes = Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAD0lEQVR4AQEEAPv/AAAA/wEDAQB8wnTbAAAAAElFTkSuQmCC",
        ),
        (char) => char.charCodeAt(0),
      );
      clipboardData.items.add(new File([bytes], "selection.png", { type: "image/png" }));
      editor.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
      return null;
    });
    await screen.getByRole("img", "selection.png", { exact: true }).waitFor();
    await app.screenshot("pasted-table");
    await expect(screen.getByRole("img", "clipboard-image-1.png", { exact: true })).toBeVisible();
    const columns = await browser.evaluate(
      () =>
        document.querySelectorAll('[data-testid="composer-editor"] table tr:first-child th').length,
    );
    expect(columns).toBe(4);
    await browser.keyboard.press("Enter");
    await screen.getByText("second fixture turn complete").waitFor();
    await app.screenshot("sent-table");
    const href = await browser.evaluate(
      () =>
        [...document.querySelectorAll("[data-user-message-body]")]
          .find((node) => node.textContent?.includes("工单中心"))
          ?.querySelector("table a")
          ?.getAttribute("href") ?? null,
    );
    expect(href).toBe("https://example.com/issue.png");
  },
);
