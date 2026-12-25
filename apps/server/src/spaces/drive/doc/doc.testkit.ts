import { SpaceBlockId } from "@t2code/contracts/spaces";

import type {
  GoogleDocument,
  GoogleParagraphElement,
  GoogleStructuralElement,
  GoogleTextStyle,
} from "../types.ts";

/** Lays elements out with the indexes `documents.get` would report. */
export type Part = (start: number) => GoogleStructuralElement;

interface Options {
  readonly style?: string;
  readonly bullet?: { readonly listId: string; readonly nestingLevel?: number };
}

type Piece = string | readonly [string, GoogleTextStyle] | GoogleParagraphElement;

export const para =
  (pieces: ReadonlyArray<Piece> | string, options: Options = {}): Part =>
  (start) => {
    let at = start;
    const list = typeof pieces === "string" ? [pieces] : pieces;
    const elements = [...list, "\n"].map((piece): GoogleParagraphElement => {
      if (typeof piece === "object" && !Array.isArray(piece)) {
        const element = piece as GoogleParagraphElement;
        return { ...element, startIndex: at, endIndex: (at += 1) };
      }
      const [content, textStyle] = typeof piece === "string" ? [piece, {}] : piece;
      return {
        startIndex: at,
        endIndex: (at += (content as string).length),
        textRun: { content: content as string, textStyle: textStyle as GoogleTextStyle },
      };
    });
    return {
      startIndex: start,
      endIndex: at,
      paragraph: {
        elements,
        paragraphStyle: { namedStyleType: options.style ?? "NORMAL_TEXT" },
        ...(options.bullet ? { bullet: options.bullet } : {}),
      },
    };
  };

export const table =
  (rows: ReadonlyArray<ReadonlyArray<string>>): Part =>
  (start) => {
    let at = start + 1;
    const tableRows = rows.map((row) => {
      at += 1;
      return {
        tableCells: row.map((text) => {
          const cellStart = at;
          at += 1;
          const content = [para(text)(at)];
          at = content[0]!.endIndex!;
          return { startIndex: cellStart, endIndex: at, content };
        }),
      };
    });
    return { startIndex: start, endIndex: at + 1, table: { tableRows } };
  };

export function googleDoc(...parts: ReadonlyArray<Part>): GoogleDocument {
  let at = 1;
  const content: Array<GoogleStructuralElement> = [{ endIndex: 1, sectionBreak: {} }];
  for (const part of parts) {
    const element = part(at);
    at = element.endIndex!;
    content.push(element);
  }
  return {
    documentId: "doc-1",
    revisionId: "rev-1",
    title: "Fixture",
    body: { content },
    lists: {
      bullets: {
        listProperties: { nestingLevels: [{ glyphSymbol: "●" }, { glyphSymbol: "○" }] },
      },
      numbers: { listProperties: { nestingLevels: [{ glyphType: "DECIMAL" }] } },
      checks: {
        listProperties: { nestingLevels: [{ glyphType: "GLYPH_TYPE_UNSPECIFIED" }, {}] },
      },
    },
    inlineObjects: {
      "img-1": {
        inlineObjectProperties: {
          embeddedObject: {
            imageProperties: { contentUri: "https://lh3.googleusercontent.com/x" },
          },
        },
      },
    },
  };
}

export const blockId = (id: string) => SpaceBlockId.make(id);
