import JSZip from "jszip";
import { expect, it } from "vite-plus/test";

import { openDocument } from "./extendedDocumentPreview";

const hidden =
  '<table:table-column table:number-columns-repeated="51" table:visibility="collapse"/>';
const visible = '<table:table-column table:number-columns-repeated="50"/>';

it.each([
  { columns: hidden + "<table:table-column/>", draft: 51, stock: 1 },
  { columns: visible + hidden, draft: 50, stock: 51 },
  { columns: visible + hidden.replace("51", "16335"), draft: 50, stock: 16335 },
  { columns: hidden + visible, draft: 101, stock: 1, overflow: true },
])("reports visible ODS column overflow ($draft/$stock)", async (row) => {
  const archive = new JSZip().file(
    "content.xml",
    `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:spreadsheet><table:table table:name="Inventory">
        ${row.columns}
        <table:table-row>
          <table:table-cell table:number-columns-repeated="${row.draft}" office:value-type="string"><text:p>Draft</text:p></table:table-cell>
          <table:table-cell table:number-columns-repeated="${row.stock}" office:value-type="string"><text:p>In stock</text:p></table:table-cell>
        </table:table-row>
      </table:table></office:spreadsheet></office:body>
    </office:document-content>`,
  );
  const preview = await openDocument(archive, "ods");
  if (preview.type !== "ods") throw new Error("Expected an ODS workbook");
  expect(preview.sheets[0]?.truncated).toBe(row.overflow ?? false);
});
