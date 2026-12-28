import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { foldSearchText } from "@t3tools/shared/path";
import { ChevronDownIcon, LanguagesIcon } from "lucide-react";
import { T, useGT, useLocale } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuSearchInput, MenuTrigger } from "../ui/menu";

/** Which languages a list of models must speak. */
export function ModelLanguageFilter(props: {
  /** `default` stands level with a search field, `sm` with a setting's other controls. */
  size?: "default" | "sm";
  /** Every language the catalog's models speak, in display order. */
  languages: readonly string[];
  selected: readonly string[];
  onSelect: (languages: string[]) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [search, setSearch] = useState("");
  const { selected } = props;
  const needle = foldSearchText(search.trim());
  const visible = props.languages.filter(
    (code) =>
      !needle ||
      code.toLowerCase().includes(needle) ||
      foldSearchText(speechLanguageLabel(code, locale)).includes(needle),
  );
  const languagesLabel =
    selected.length === 0
      ? gt`All languages`
      : selected.map((code) => speechLanguageLabel(code, locale)).join(", ");
  return (
    <MenuPrimitive.FilterProvider filter={null}>
      <Menu onOpenChange={(open) => (open ? undefined : setSearch(""))}>
        <MenuTrigger
          render={<Button size={props.size ?? "sm"} variant="outline" className="max-w-44" />}
          aria-label={gt`Filter by language: ${{ languagesLabel }}`}
        >
          <LanguagesIcon />
          <span className="truncate">{languagesLabel}</span>
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuSearchInput
            autoFocus
            render={<MenuPrimitive.Input />}
            aria-label={gt({ context: "spoken languages" })`Search languages`}
            placeholder={gt({ context: "spoken languages" })`Search languages`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <MenuPrimitive.List>
            <div
              role="group"
              aria-label={gt`Browse models by language`}
              className="max-h-72 overflow-y-auto"
            >
              {needle ? null : (
                <MenuCheckboxItem
                  checked={selected.length === 0}
                  onCheckedChange={() => props.onSelect([])}
                >
                  <T>All languages</T>
                </MenuCheckboxItem>
              )}
              {visible.map((code) => (
                <MenuCheckboxItem
                  key={code}
                  checked={selected.includes(code)}
                  onCheckedChange={() =>
                    props.onSelect(
                      selected.includes(code)
                        ? selected.filter((language) => language !== code)
                        : [...selected, code],
                    )
                  }
                >
                  {speechLanguageLabel(code, locale)}
                </MenuCheckboxItem>
              ))}
              {visible.length === 0 && (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>No languages match.</T>
                </p>
              )}
            </div>
          </MenuPrimitive.List>
        </MenuPopup>
      </Menu>
    </MenuPrimitive.FilterProvider>
  );
}
