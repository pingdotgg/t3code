import type { DesktopVideoCast, VideoCastCommand, VideoCastEvent } from "@t3tools/contracts/ipc";
import { createRef, StrictMode } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import htmlVideoPage from "../../../../desktop/src/cast/htmlVideoPage.js?raw";
import { render, stubGlobal } from "../../../test/render";
import { BrowserDocumentFrame } from "../files/BrowserDocumentFrame";
import { documentVideoUrl, HtmlVideoCast } from "./HtmlVideoCast";

function receiver() {
  const commands: VideoCastCommand[] = [];
  let emit: ((event: VideoCastEvent) => void) | undefined;
  const videoCast: DesktopVideoCast = {
    listen(_id, receive) {
      emit = receive;
      return () => {
        emit = undefined;
      };
    },
    async send(_id, command) {
      commands.push(command);
      if (command.type === "search") {
        emit?.({ type: "receiver", id: "test", name: "Test receiver" });
        emit?.({ type: "scanned" });
      }
      if (command.type === "start") {
        emit?.({ type: "read", id: 9, offset: 1, length: 2 });
        emit?.({ type: "status", state: "PLAYING", time: 2, duration: 10 });
      }
      return true;
    },
  };
  return { videoCast, commands };
}

function html(body: string) {
  const src = URL.createObjectURL(
    new Blob(
      [
        "<!doctype html><style>body{margin:0}video{display:block;width:300px;height:130px}</style>",
        body,
        "<script>",
        htmlVideoPage,
        "</script>",
      ],
      { type: "text/html" },
    ),
  );
  return { src, [Symbol.dispose]: () => URL.revokeObjectURL(src) };
}

function frame(src: string, htmlRender: boolean) {
  return (
    <StrictMode>
      <div className="flex flex-col" style={{ width: 400, height: 320 }}>
        <BrowserDocumentFrame
          pdf={false}
          title="Review"
          src={src}
          htmlRender={htmlRender}
          documentId="film"
        />
      </div>
    </StrictMode>
  );
}

describe("HTML video casting", () => {
  it("requests ranges only for the chosen relative MP4 and never gives the page the receiver", async () => {
    const { videoCast, commands } = receiver();
    using _desktop = stubGlobal("desktopBridge", { videoCast });
    const doc = "https://example.test/api/assets/test/latest.html";
    const initial = new URL("cache/out/film.mp4", doc).href;
    const fetches: unknown[] = [];
    const original = window.fetch;
    using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("https://example.test/")) return original(input, init);
      const range = new Headers(init?.headers).get("range");
      fetches.push([String(input), range, init?.redirect, init?.credentials]);
      const end = Number(/^bytes=0-(\d+)$/.exec(range ?? "")?.[1]);
      const probe = Number.isSafeInteger(end);
      if (probe && end >= 1024 * 1024) throw new Error("Unexpected full video fetch");
      return new Response(probe ? new Uint8Array(end + 1) : new Uint8Array([2, 3]), {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${probe ? `0-${end}` : "1-2"}/69000000`,
          ETag: "version-2",
        },
      });
    });
    const frameRef = createRef<HTMLIFrameElement>();
    const srcDoc = `<!doctype html><base href="${doc}"><body style="margin:0"><video controls preload="none" src="cache/out/film.mp4"></video>
      <script>
        parent.postMessage({type:"search"},"*");
        parent.postMessage({type:"start",device:"test"},"*");
        document.title = typeof window.desktopBridge;
        ${htmlVideoPage}
      </script>`;
    await using screen = await render(
      <div style={{ position: "relative", width: 400, height: 300 }}>
        <iframe title="Page" ref={frameRef} src={doc} srcDoc={srcDoc} sandbox="allow-scripts" />
        <HtmlVideoCast frameRef={frameRef} src={doc} />
      </div>,
    );
    const cast = screen.getByRole("button", { name: "Cast to TV" });
    await expect.element(cast).toBeVisible();
    expect(commands).toEqual([]);
    expect(fetches).toEqual([]);
    await cast.click();
    expect(fetches).toEqual([]);
    await userEvent.click(page.getByRole("button", { name: "Test receiver" }));
    await expect
      .poll(() => commands.at(-1))
      .toEqual({ type: "chunk", id: 9, bytes: new Uint8Array([2, 3]) });
    expect(fetches).toEqual([
      [initial, "bytes=0-0", "error", "omit"],
      [initial, expect.stringMatching(/^bytes=0-\d{2,6}$/), "error", "omit"],
      [initial, "bytes=1-2", "error", "omit"],
    ]);
    expect(commands[1]).toEqual({
      type: "start",
      device: "test",
      size: 69000000,
      mime: "video/mp4",
      time: 0,
    });
    await userEvent.click(page.getByRole("button", { name: "Stop casting" }));
    expect(commands.at(-1)).toEqual({ type: "stop" });
  });

  it.each([false, true])(
    "casts only the selected sandboxed video (rendered attachment: %s)",
    async (htmlRender) => {
      const { commands, videoCast } = receiver();
      using _desktop = stubGlobal("desktopBridge", { videoCast });
      using doc = html(`
      <video controls preload=none src="data:video/mp4;base64,BQYHCA=="></video>
      <video id="second" controls preload=none><source type="video/mp4" src="data:video/mp4;base64,AQIDBA=="></video>
      <script>
        const film = document.getElementById('second');
        Object.defineProperty(film, "currentTime", { value: 1.25, writable: true });
        film.pause = () => document.getElementById('resume').hidden = false;
      </script>
      <button id="resume" hidden onclick="film.dispatchEvent(new Event('play'))">Resume here</button>
    `);
      await using screen = await render(frame(doc.src, htmlRender));
      const viewer = screen.getByTitle("Review");
      expect(viewer.element().getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(viewer.element().getAttribute("name")).toMatch(/^t3-document-/);
      const buttons = screen.getByRole("button", { name: "Cast to TV" });
      await expect.element(buttons.nth(1)).toBeVisible();
      expect(buttons.elements()).toHaveLength(2);
      const bounds = buttons.nth(1).element().getBoundingClientRect();
      const docBounds = viewer.element().getBoundingClientRect();
      expect(bounds.left - docBounds.left).toBeGreaterThan(240);
      expect(bounds.right - docBounds.left).toBeLessThan(301);
      expect(bounds.top - docBounds.top).toBeCloseTo(138, 0);
      expect(commands).toEqual([]);
      await buttons.nth(1).click();
      expect(commands).toEqual([{ type: "search" }]);
      await userEvent.click(page.getByRole("button", { name: "Test receiver" }));
      await expect
        .poll(() => commands.at(-1))
        .toEqual({ type: "chunk", id: 9, bytes: new Uint8Array([2, 3]) });
      expect(commands[1]).toEqual({
        type: "start",
        device: "test",
        size: 4,
        mime: "video/mp4",
        time: 1.25,
      });
      await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
      await page.frameLocator(viewer).getByText("Resume here").click();
      await expect.poll(() => commands.at(-1)).toEqual({ type: "stop" });
      await expect.element(buttons.nth(1)).toBeVisible();
    },
  );

  it("tracks dynamic object URLs and scrolling, hides invisible players and releases on revision change", async () => {
    const { commands, videoCast } = receiver();
    using _desktop = stubGlobal("desktopBridge", { videoCast });
    using doc = html(`
      <video hidden style="display:none" src="data:video/mp4;base64,BQYHCA=="></video>
      <button id="add">Show film</button>
      <div style="height:700px"></div>
      <script>
        document.getElementById("add").onclick = () => {
          const video = document.createElement("video");
          video.preload = "none";
          video.src = URL.createObjectURL(new Blob([new Uint8Array([4,5,6])],{type:"video/mp4"}));
          document.body.append(video);
          video.scrollIntoView();
        };
      </script>
    `);
    await using screen = await render(frame(doc.src, false));
    const viewer = screen.getByTitle("Review");
    const cast = screen.getByRole("button", { name: "Cast to TV" });
    await expect.element(viewer).toBeVisible();
    await expect.element(cast).not.toBeInTheDocument();
    await page.frameLocator(viewer).getByText("Show film").click();
    await cast.click();
    await userEvent.click(page.getByRole("button", { name: "Test receiver" }));
    await expect
      .poll(() => commands.at(-1))
      .toEqual({ type: "chunk", id: 9, bytes: new Uint8Array([5, 6]) });
    using next = html("<p>Next revision</p>");
    await screen.rerender(frame(next.src, false));
    await expect.poll(() => commands.at(-1)).toEqual({ type: "stop" });
    await expect.element(cast).not.toBeInTheDocument();
    using last = html('<video preload=none src="data:video/mp4;base64,BQYHCA=="></video>');
    await screen.rerender(frame(last.src, false));
    await expect.element(cast).toBeVisible();
  });

  it("accepts relative videos under the signed folder, including a renewal, and refuses other grants or origins", () => {
    const doc = "https://host/api/assets/one/latest.html";
    const next = "https://host/api/assets/two/latest.html";
    const video = "https://host/api/assets/one/cache/out/clip%20one.mp4#t=8";
    expect(documentVideoUrl(doc, video, next)).toBe(
      "https://host/api/assets/two/cache/out/clip%20one.mp4",
    );
    expect(documentVideoUrl(doc, video, "https://host/api/assets/other/page.html")).toBe(
      video.split("#")[0],
    );
    for (const url of [
      "https://other/api/assets/one/clip.mp4",
      "https://host/api/assets/two/clip.mp4",
      "https://host/api/assets/one/../two/clip.mp4",
      "https://host/api/assets/one/%2f..%2fclip.mp4",
      "https://host/api/assets/one/clip.mp4?anything",
      "https://user@host/api/assets/one/clip.mp4",
      "https://host/api/assets/one/secret.txt",
      "file:///clip.mp4",
      "blob:null/1234",
    ])
      expect(documentVideoUrl(doc, url, next)).toBeNull();
  });
});
