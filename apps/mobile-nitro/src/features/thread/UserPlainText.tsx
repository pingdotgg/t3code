import { Text, View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";
import { plainTextRuns } from "./userMessageText.ts";

/** A user message as it was typed, each line on the side it had in the composer. */
export function UserPlainText(props: {
  readonly text: string;
  readonly fontSize: number;
  readonly lineHeight?: number;
}) {
  const theme = useTheme();
  const style = {
    fontSize: props.fontSize,
    color: theme.userBubbleForeground,
    numberOfLines: 0,
    ...(props.lineHeight === undefined ? {} : { lineHeight: props.lineHeight }),
  };
  const runs = plainTextRuns(props.text);
  if (runs === null) return <Text {...style}>{props.text}</Text>;
  return (
    <View>
      {runs.map((run, index) => (
        <Text
          // oxlint-disable-next-line react/no-array-index-key -- Runs of one string have no other identity.
          key={index}
          {...style}
          textAlign={run.direction === "rtl" ? "end" : "start"}
        >
          {run.text}
        </Text>
      ))}
    </View>
  );
}
