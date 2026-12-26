import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { Image } from "expo-image";
import { Image as RNImage, Platform, Pressable, useWindowDimensions, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type {
  getQuestionAnswerHistory,
  QuestionAnswerParts,
} from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { contextChipIcon, contextChipPresentation } from "../../lib/composerChipPresentation";
import { contextChipIconSource } from "../../lib/contextChipIconSource";
import { useContextChipTextStyle } from "../../native/useEnrichedLinkVariants";
import { useAssetUrl } from "../../state/assets";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";

const SECRET_CHIP_ICON = contextChipIconSource(
  contextChipIcon(contextChipPresentation("secret"), ""),
);

/** A saved key inside `text-sm` text, matching the link chip a sent message draws for it. */
function SavedSecretChip(props: { name: string }) {
  const { fontScale } = useWindowDimensions();
  const iconSize = useScaledTextRole("footnote").fontSize * fontScale;
  const textStyle = useContextChipTextStyle("secret");
  return (
    <Text style={textStyle}>
      <RNImage
        accessible={false}
        source={SECRET_CHIP_ICON}
        style={{
          width: iconSize,
          height: iconSize,
          tintColor: textStyle.color,
          // Android stands inline images on the baseline; iOS already centers them on the capitals.
          transform: Platform.OS === "android" ? [{ translateY: iconSize * 0.15 }] : undefined,
        }}
      />
      {`\u00a0${props.name}`}
    </Text>
  );
}

/** Inline content for a `Text`: each saved key shows as a lock and its name. */
export function QuestionAnswerText(props: { parts: QuestionAnswerParts }) {
  let offset = 0;
  return props.parts.map((part) => {
    const key = offset;
    offset += typeof part === "string" ? part.length : part.secret.length;
    return typeof part === "string" ? part : <SavedSecretChip key={key} name={part.secret} />;
  });
}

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

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  return (
    <View className="ms-8 gap-2 pt-1.5">
      {props.entries.map(({ id, question, text, parts, attachments }) => (
        <View key={id} className="gap-1">
          {question ? <Text className="text-sm text-foreground-muted">{question}</Text> : null}
          {text ? (
            <Text className="ms-3 text-sm text-foreground">
              <QuestionAnswerText parts={parts} />
            </Text>
          ) : null}
          {attachments.map((attachment) => (
            <AnswerFile
              key={attachment.id}
              environmentId={props.environmentId}
              attachment={attachment}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
