import { secretRequestPrivacyNote } from "@t3tools/client-runtime/secret-request";
import type { PastedSecretPart } from "@t3tools/shared/pastedSecretReferences";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { SECRET_CHIP_ACCENT } from "./composerChips.ts";
import { messageChipColor, messageTextColor } from "./threadLinkChips.logic.ts";

type AnswerPart = string | PastedSecretPart;

function answerLines(parts: ReadonlyArray<AnswerPart>) {
  let line: Array<{ readonly start: number; readonly part: AnswerPart }> = [];
  const lines = [{ start: 0, pieces: line }];
  let offset = 0;
  for (const part of parts) {
    if (typeof part !== "string") {
      line.push({ start: offset, part });
      offset += part.reference.length;
      continue;
    }
    for (const [index, text] of part.split("\n").entries()) {
      if (index > 0) {
        offset += 1;
        line = [];
        lines.push({ start: offset, pieces: line });
      }
      if (text) line.push({ start: offset, part: text });
      offset += text.length;
    }
  }
  return lines;
}

/** An answer holding saved keys. `Text` takes no inline views, so each line is a wrapping row. */
export function AnswerWithSecrets(props: { readonly parts: ReadonlyArray<AnswerPart> }) {
  const m = useMessages();
  const theme = useTheme();
  const color = messageChipColor(theme, SECRET_CHIP_ACCENT, messageTextColor(theme));
  return (
    <View layout={{ marginLeft: 12 }}>
      {answerLines(props.parts).map((line) => (
        <View
          key={line.start}
          layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", minHeight: 17 }}
        >
          {line.pieces.map(({ start, part }) =>
            typeof part === "string" ? (
              <Text key={start} fontSize={14} color={theme.foreground} layout={{ flexShrink: 1 }}>
                {/* Text measurement drops an edge space, which would join the word to the key. */}
                {part.replace(/^ | $/g, "\u00a0")}
              </Text>
            ) : (
              <Pressable
                key={start}
                onPress={() =>
                  void showAlert(part.name, secretRequestPrivacyNote({ delivery: "file" }, m))
                }
                layout={{ flexDirection: "row", alignItems: "center", gap: 3 }}
              >
                <Icon name="lock" size={13} color={color} />
                <Text fontSize={14} fontWeight="medium" color={color}>
                  {part.name}
                </Text>
              </Pressable>
            ),
          )}
        </View>
      ))}
    </View>
  );
}
