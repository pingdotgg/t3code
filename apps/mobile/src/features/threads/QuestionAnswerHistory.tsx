import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { Image } from "expo-image";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { getQuestionAnswerHistory } from "@t3tools/client-runtime/work-log/user-input";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { assetImageSource } from "../../lib/assetImageSource";
import { useAssetUrl } from "../../state/assets";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useAssetUrl(props.environmentId, resource);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!url}
      onPress={() => {
        if (url) void tryOpenExternalUrl(url);
      }}
      className="gap-1"
    >
      {props.attachment.type === "image" && url ? (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

const MARK_SIZE = 16;

/** A question beside a rail, over its answer beside a check. */
export function QuestionReplyLayout(props: {
  readonly question: ReactNode;
  readonly answer: ReactNode;
  /** The answer's line height, which the check centers on. */
  readonly lineHeight: number;
  readonly inBubble?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <View className="gap-2">
      {props.question ? (
        <View className="ps-3">
          <View
            className={cn(
              "absolute inset-y-0 start-0 w-0.5 rounded-full",
              props.inBubble ? "bg-user-bubble-foreground/20" : "bg-foreground/15",
            )}
          />
          {props.question}
        </View>
      ) : null}
      {props.answer ? (
        <View className="ps-[22px]">
          <View
            className="absolute top-0 start-0 justify-center"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={{ height: props.lineHeight }}
          >
            <SymbolView
              name="checkmark"
              size={MARK_SIZE}
              tintColorClassName={
                props.inBubble ? "accent-user-bubble-foreground-muted" : "accent-foreground-muted"
              }
              type="monochrome"
            />
          </View>
          {props.answer}
        </View>
      ) : null}
      {props.children}
    </View>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  return (
    <View className="ms-8 gap-3 pt-1.5 pb-1">
      {props.entries.map(({ id, question, text, attachments }) => (
        <QuestionReplyLayout
          key={id}
          lineHeight={20}
          question={
            question ? <Text className="text-sm text-foreground-muted">{question}</Text> : null
          }
          answer={text ? <Text className="text-sm text-foreground">{text}</Text> : null}
        >
          {attachments.length > 0 ? (
            <View className="gap-1">
              {attachments.map((attachment) => (
                <AnswerFile
                  key={attachment.id}
                  environmentId={props.environmentId}
                  attachment={attachment}
                />
              ))}
            </View>
          ) : null}
        </QuestionReplyLayout>
      ))}
    </View>
  );
}
