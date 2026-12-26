import {
  CODE_BLOCK_LANGUAGES,
  type CodeBlockLanguage,
  codeLanguageEntry,
  filterCodeLanguages,
} from "@t3tools/client-runtime/composer-editor/code-languages";
import type * as Html from "effect/ui/html/Html";
import { msg, type M } from "gt-i18n";
import { Check } from "lucide";

import { Command, LucideIcon, Popover } from "../../ui/index.ts";
import { fileTypeIconStyle } from "../../ui/fileTypeIcon.ts";
import { languageIconStyle } from "../../lib/wordsMarkdown.ts";
import { ComposerMessage } from "./composerState.ts";

type H = Html.H<ComposerMessage>;

// Command items need a non-empty value, and Plain text's id is "".
const itemValue = (id: string) => `language:${id}`;

const languageIcon = (h: H, id: string) =>
  h.span
    .attr("aria-hidden", "true")
    .class("inline-block shrink-0")
    .attr("style", (id ? languageIconStyle(id) : null) ?? fileTypeIconStyle("file.txt", 14) ?? "");

/** apps/web's ComposerCodeBlockLanguagePicker: a searchable list under the code block's button. */
export const CodeLanguagePickerPopover = (
  h: H,
  m: M,
  picker: { readonly anchorId: string; readonly language: string; readonly query: string },
) => {
  const current = codeLanguageEntry(picker.language)?.id ?? picker.language;
  const languages: ReadonlyArray<CodeBlockLanguage> = CODE_BLOCK_LANGUAGES.map((entry) => ({
    id: entry.id,
    label: m(entry.label),
  }));
  const items = languages.some((entry) => entry.id === current)
    ? languages
    : [{ id: current, label: current }, ...languages];
  const filtered = filterCodeLanguages(items, picker.query);
  return Popover.Root(h, {
    key: `code-language:${picker.anchorId}`,
    props: { open: true, anchor: picker.anchorId, side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => undefined,
      onClose: () => ComposerMessage.ClosedCodeLanguagePicker(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover.mounted &&
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-56",
            popupAttributes: { "aria-label": m(msg("Code language")) },
            children: [
              Command.Root(h, {
                key: "code-language-command",
                props: {
                  ...Command.props,
                  value: picker.query,
                  items: Command.itemsOf(filtered.map((entry) => ({ value: itemValue(entry.id) }))),
                },
                onEmit: Command.events(h, {
                  onUpdate: (query) => ComposerMessage.UpdatedCodeLanguageQuery({ query }),
                  onPick: (value) =>
                    ComposerMessage.PickedCodeLanguage({
                      language: value.slice(itemValue("").length),
                    }),
                }),
                view: (command) =>
                  h.div.class("flex min-h-0 flex-col").children(
                    Command.Input(h, command, {
                      label: m(msg("Search languages")),
                      placeholder: m(msg("Search languages")),
                    }),
                    Command.List(h, command).children(
                      filtered.length === 0
                        ? h.div
                            .attr("role", "status")
                            .class("px-3 py-6 text-center text-sm text-muted-foreground")
                            .children(m(msg("No matching languages.")))
                        : filtered.map((entry) =>
                            Command.Item(h, command, { value: itemValue(entry.id) })
                              .key(entry.id || "plain")
                              .children(
                                languageIcon(h, entry.id),
                                h.span.class("min-w-0 flex-1 truncate").children(entry.label),
                                entry.id === current
                                  ? h.span
                                      .class("ml-auto inline-flex")
                                      .children(LucideIcon(h, Check, { size: 14 }))
                                  : null,
                              ),
                          ),
                    ),
                  ),
              }),
            ],
          }),
      ),
  });
};
