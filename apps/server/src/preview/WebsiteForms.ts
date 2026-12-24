import type {
  PreviewAutomationClickInput,
  PreviewAutomationRequest,
  PreviewAutomationSelectInput,
  PreviewAutomationTypeInput,
} from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { Page } from "playwright-core";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";

export const reviewForm = Effect.fn("WebsiteForms.review")(function* (preview: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dialog = yield* spawner.spawn(
    ChildProcess.make(
      "/usr/bin/zenity",
      [
        "--text-info",
        "--title=T4 · Review website submission",
        "--width=720",
        "--height=540",
        "--font=Monospace 11",
        "--checkbox=I have checked the destination and every field",
        "--ok-label=Send once",
        "--cancel-label=Cancel",
      ],
      {
        stdin: Stream.make(new TextEncoder().encode(preview)),
        stdout: "ignore",
        stderr: "ignore",
      },
    ),
  );
  return (yield* dialog.exitCode) === 0;
}, Effect.scoped);

// The server package has no DOM library. Run only on the script-disabled, offline
// page and use Chromium's own form validation and successful-control rules.
interface FormElement {
  readonly type: string;
  readonly form?: FormElement;
  readonly elements: ArrayLike<FormElement>;
  matches(selector: string): boolean;
  getAttribute(name: string): string | null;
}

const describeForm = (element: unknown) => {
  const button = element as FormElement;
  const { HTMLFormElement, FormData } = globalThis as unknown as {
    HTMLFormElement: { prototype: { checkValidity(): boolean } };
    FormData: new (form: FormElement, submitter: FormElement) => Iterable<[string, unknown]>;
  };
  const form = button.form;
  if (!form || button.type !== "submit" || button.matches(":disabled")) return null;
  const controls = Reflect.get(
    HTMLFormElement.prototype,
    "elements",
    form,
  ) as FormElement["elements"];
  const attr = (name: string) => button.getAttribute("form" + name) ?? form.getAttribute(name);
  const target = attr("target") || "_self";
  const method = (attr("method") || "get").toUpperCase();
  const enctype = (attr("enctype") || "application/x-www-form-urlencoded").toLowerCase();
  if (
    target !== "_self" ||
    enctype !== "application/x-www-form-urlencoded" ||
    !["GET", "POST"].includes(method) ||
    controls.length > 128 ||
    Array.from(controls).some((control) =>
      control.matches(
        'input[type="password" i],input[type="file" i],[autocomplete*="one-time-code" i],[autocomplete*="password" i],[autocomplete*="cc-" i]',
      ),
    ) ||
    !HTMLFormElement.prototype.checkValidity.call(form)
  )
    return null;
  const fields = new URLSearchParams();
  for (const [name, value] of new FormData(form, button)) {
    if (typeof value !== "string" || value.length > 16384 || name.length > 256) return null;
    fields.append(name, value.replace(/\r\n|\r|\n/g, "\r\n"));
  }
  const data = fields.toString();
  if (data.length > 16384) return null;
  return { action: attr("action") || "", method, data };
};

export const stage = async (page: Page, request: PreviewAutomationRequest) => {
  const input = request.input as PreviewAutomationClickInput;
  const locator = input.locator ?? input.selector;
  if (!locator?.startsWith("aria-ref=")) throw Error("Missing ref");
  const control = ServerBrowserPage.targetLocator(page, { locator })!;
  const timeout = request.timeoutMs;
  const eligible = control.and(
    page.locator(
      'form :is(input,textarea,select,button):enabled:not([readonly]):not([type=password i],[type=file i],[type=hidden i],[autocomplete*="one-time-code" i],[autocomplete*="password" i],[autocomplete*="cc-" i])',
    ),
  );
  if (!(await eligible.isVisible())) throw Error("Unknown form field");
  if (request.operation === "type") {
    const text = request.input as PreviewAutomationTypeInput;
    const prefix = text.clear ? "" : await eligible.inputValue({ timeout });
    if (prefix.length + text.text.length > 16384) throw Error("Value too long");
    await eligible.fill(prefix + text.text, { timeout });
    return {};
  }
  if (request.operation === "select") {
    return ServerBrowserPage.select(page, request.input as PreviewAutomationSelectInput);
  }
  if (
    request.operation !== "click" ||
    (input.button ?? "left") !== "left" ||
    (input.clickCount ?? 1) !== 1
  )
    throw Error("Unsupported action");
  if (await eligible.and(page.locator("input:is([type=checkbox i],[type=radio i])")).count()) {
    await eligible.click({ timeout });
    return {};
  }
  const submission = await eligible.evaluate(describeForm, undefined, { timeout });
  if (!submission) throw Error("Unsupported form");
  return { submission };
};

const quote = (value: string) =>
  JSON.stringify(value).replace(
    /[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => "\\u{" + char.codePointAt(0)!.toString(16) + "}",
  );

export const reviewText = (
  tab: { alias: string; projectId: string; account: string; url: string; threadId: string },
  method: string,
  destination: string,
  data: string,
) =>
  [
    "Check this request before sending. It can change your account.",
    "The site and the agent supplied the field values below.",
    "",
    "Website  site:" + tab.alias,
    "Account  " + quote(tab.account),
    "Project  " + quote(tab.projectId),
    "Thread   " + quote(tab.threadId),
    "Page     " + quote(tab.url),
    "",
    method + " " + quote(destination),
    "",
    "All fields including hidden values",
    ...Array.from(new URLSearchParams(data), ([key, value]) => quote(key) + " = " + quote(value)),
    "",
    "End of request",
  ].join("\n");
