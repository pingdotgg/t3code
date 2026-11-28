import JSZip from "jszip";
import { expect, it } from "vite-plus/test";

import { openDocument } from "./extendedDocumentPreview";

it.each([true, false])("keeps ODS addresses (split: %s)", async (split) => {
  const runs = split ? [1024, 1] : [1025];
  const archive = new JSZip().file(
    "content.xml",
    `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:spreadsheet><table:table table:name="Inventory">
        ${runs.map((count) => `<table:table-column table:number-columns-repeated="${count}" table:visibility="collapse"/>`).join("")}
        <table:table-column/>
        <table:table-row>
          ${runs.map((count) => `<table:table-cell table:number-columns-repeated="${count}"/>`).join("")}
          <table:table-cell office:value-type="string"><text:p>In stock</text:p></table:table-cell>
        </table:table-row>
      </table:table></office:spreadsheet></office:body>
    </office:document-content>`,
  );
  const preview = await openDocument(archive, "ods");
  if (preview.type !== "ods") throw new Error("Expected an ODS workbook");
  expect(preview.sheets[0]?.columnIndexes?.[0]).toBe(1025);
  expect(preview.sheets[0]?.rows).toEqual([["In stock"]]);
});
