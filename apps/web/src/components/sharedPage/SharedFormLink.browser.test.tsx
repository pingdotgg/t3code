import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render, stubGlobal } from "../../../test/render";
import { SharedFormLink } from "./SharedFormLink";
import { SharedPage } from "./SharedPage";

const FORM = {
  blockId: "b9",
  viewId: "v9",
  title: "Feedback",
  questions: [{ propertyId: "title", type: "title", label: "Your name", required: true }],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function stubFetch(get: () => Response) {
  const gets: Array<{ url: URL; headers: Headers }> = [];
  const posts: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://host.example");
    if (init?.method !== "POST") {
      gets.push({ url, headers: new Headers(init?.headers) });
      return get();
    }
    posts.push({ headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return json({ status: "received" });
  });
  return { fetch, gets, posts };
}

describe("SharedFormLink", () => {
  it("loads the form with only the credential and submits with the returned block and view", async () => {
    const stub = stubFetch(() => json(FORM));
    using _fetch = stubGlobal("fetch", stub.fetch);
    await using screen = await render(<SharedFormLink credential="f.l1.sig" />, { router: "/" });

    await userEvent.fill(screen.getByRole("textbox", { name: /Your name/ }), "Ada");
    await userEvent.click(screen.getByRole("button", { name: "Submit" }));

    await expect.element(screen.getByText("Thanks, your response was recorded.")).toBeVisible();
    expect(stub.gets).toHaveLength(1);
    expect(stub.gets[0]!.url.search).toBe("");
    expect(stub.gets[0]!.headers.get("x-t2-page-share")).toBe("f.l1.sig");
    expect(stub.posts[0]!.body).toMatchObject({
      block: "b9",
      view: "v9",
      answers: { title: "Ada" },
    });
    expect(stub.posts[0]!.body).not.toHaveProperty("page");
  });

  it("says the form stopped accepting responses when the link ended", async () => {
    const stub = stubFetch(() => json({ reason: "inactive", message: "ended" }, 403));
    using _fetch = stubGlobal("fetch", stub.fetch);
    await using screen = await render(<SharedFormLink credential="f.l1.sig" />, { router: "/" });
    await expect
      .element(screen.getByText("This form is no longer accepting responses."))
      .toBeVisible();
  });
});

describe("SharedPage with a form", () => {
  it("shows only the form for an f. credential and never requests the page", async () => {
    const stub = stubFetch(() => json(FORM));
    using _fetch = stubGlobal("fetch", stub.fetch);
    await using screen = await render(<SharedPage />, { router: "/?form=1#f.l1.sig" });

    await expect.element(screen.getByRole("textbox", { name: /Your name/ })).toBeVisible();
    expect(stub.gets.map((get) => get.url.pathname)).toEqual([expect.stringContaining("form")]);
  });

  it("still renders a form from a page credential with the form query", async () => {
    const stub = stubFetch(() => json({ ...FORM, blockId: undefined }));
    using _fetch = stubGlobal("fetch", stub.fetch);
    await using screen = await render(<SharedPage />, {
      router: "/?page=p1&block=b1&view=v9&form=1#cred.sig",
    });

    await expect.element(screen.getByRole("textbox", { name: /Your name/ })).toBeVisible();
    expect(Object.fromEntries(stub.gets[0]!.url.searchParams)).toEqual({
      page: "p1",
      block: "b1",
      view: "v9",
    });
  });
});
