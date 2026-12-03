/// <reference lib="dom" />
import { expect } from "e2e";
import JSZip from "jszip";

import { test, WEB } from "./t3.ts";

test(
  "Copying a newly opened ODS sheet does not silently drop offscreen rows",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const zip = new JSZip();
    zip.file("mimetype", "application/vnd.oasis.opendocument.spreadsheet");
    const row = (value: string) =>
      `<table:table-row><table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell></table:table-row>`;
    const rows = Array.from({ length: 150 }, (_, index) => row(`Shipment ${index + 1}`));
    zip.file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
       xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
       xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2">
       <office:body><office:spreadsheet>
         <table:table table:name="Overview">${row("Overview ready")}</table:table>
         <table:table table:name="Shipments">${rows.join("")}</table:table>
       </office:spreadsheet></office:body>
     </office:document-content>`,
    );
    await t3.project("demo", {
      "shipments.ods": await zip.generateAsync({ type: "nodebuffer" }),
    });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();

    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("shipments.ods");
    await screen.getByRole("option", "shipments.ods", { exact: false }).tap();
    await screen.getByRole("cell", "Overview ready", { exact: true }).waitFor();

    await browser.evaluate(() => {
      const postMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (
        this: Worker,
        message: { type?: string; sheet?: number },
        options?: Transferable[] | StructuredSerializeOptions,
      ) {
        if (message.type === "sheet-copy" && message.sheet === 1) {
          // Keep the worker's real copy request behind the first copy gesture on this sheet.
          document.addEventListener(
            "copy",
            () => {
              Worker.prototype.postMessage = postMessage;
              Reflect.apply(postMessage, this, [message, options]);
            },
            { once: true },
          );
        } else {
          Reflect.apply(postMessage, this, [message, options]);
        }
      };
      return null;
    });

    await screen.getByRole("button", "Next sheet").tap();
    await screen.getByRole("cell", "Shipment 1", { exact: true }).tap();
    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.press("ControlOrMeta+c");
    await browser.evaluate(() => {
      const target = document.createElement("textarea");
      target.setAttribute("aria-label", "Pasted shipments");
      Object.assign(target.style, {
        position: "fixed",
        zIndex: "99999",
        left: "24px",
        top: "80px",
        width: "240px",
        height: "360px",
        color: "white",
        background: "black",
      });
      document.body.append(target);
      target.focus();
      return null;
    });
    await browser.keyboard.press("ControlOrMeta+v");
    const pasted = await browser.evaluate(
      () => document.querySelector<HTMLTextAreaElement>('[aria-label="Pasted shipments"]')!.value,
    );
    await app.screenshot("first-copy-after-switching-sheets");
    const copiedRows = pasted.split("\n").map((row) => row.trim());
    const firstAndLast = ["Shipment 1", "Shipment 150"];
    expect(firstAndLast.filter((row) => copiedRows.includes(row))).toEqual(firstAndLast);
  },
);
