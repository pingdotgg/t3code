import { it, expect } from "vite-plus/test";
import { matchingPages, paperStore, readPaper, publications } from "./researchPapers";

function sample() {
  let source = "%PDF-1.4\n";
  const offsets: number[] = [];
  function object(content: string) {
    offsets.push(source.length);
    source += offsets.length + " 0 obj\n" + content + "\nendobj\n";
  }
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object("<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>");
  for (const id of [5, 6])
    object(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 7 0 R >> >> /Contents " +
        id +
        " 0 R >>",
    );
  for (const text of ["First result", "Second result 42"]) {
    const stream = "BT /F1 12 Tf 12 100 Td (" + text + ") Tj ET\n";
    object("<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream");
  }
  object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const xref = source.length;
  source +=
    "xref\n0 8\n0000000000 65535 f \n" +
    offsets.map((n) => String(n).padStart(10, "0") + " 00000 n \n").join("") +
    "trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n" +
    xref +
    "\n%%EOF\n";
  return new File([source], "example.pdf", { type: "application/pdf" });
}
it("indexes all PDF pages, persists per project and removes only the chosen paper", async () => {
  const paper = await readPaper("project-a", sample());
  expect(paper.pages).toEqual(["First result", "Second result 42"]);
  await paperStore(paper.scope, paper);
  try {
    const stored = (await paperStore(paper.scope)).find((p) => p.id === paper.id)!;
    expect(matchingPages(stored, "RESULT")).toEqual([0, 1]);
    expect(matchingPages(stored, "second result 42")).toEqual([1]);
    expect(matchingPages(stored, "first second")).toEqual([]);
    expect(await paperStore("project-b")).toEqual([]);
    await paperStore("project-b", paper.id);
    expect((await paperStore(paper.scope)).length).toBe(1);
  } finally {
    await paperStore(paper.scope, paper.id);
  }
  expect(await paperStore(paper.scope)).toEqual([]);
});
it("handles both catalog formats and keeps markup out of quoted evidence", () => {
  const [a] = publications({
    message: {
      items: [
        {
          title: ["Title"],
          author: [{ family: "Author" }],
          published: { "date-parts": [[2025]] },
          DOI: "10.1234/abc",
          abstract: "<jats:p>Methods</jats:p>",
        },
      ],
    },
  });
  expect(a).toEqual({
    title: "Title · Author · 2025 · https://doi.org/10.1234/abc",
    text: "Methods",
    url: "https://doi.org/10.1234/abc",
  });
  const [b] = publications({
    resultList: { result: [{ id: "123", source: "MED", title: "Study", abstractText: "Text" }] },
  });
  expect(b?.url).toBe("https://europepmc.org/article/MED/123");
  expect(
    publications({ message: { items: [{ title: ["No abstract"], DOI: "javascript:foo" }] } })[0]
      ?.url,
  ).toBe("");
  expect(() => publications({ error: "offline" })).toThrow();
});
