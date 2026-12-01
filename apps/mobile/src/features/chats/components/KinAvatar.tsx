import { Blobatar } from "@blobatar/react-native";
import {
  kinInitials,
  kinInitialsFontSize,
  kinInitialsTone,
} from "@t3tools/client-runtime/kin/kinFaces";
import { kinPersonSeed } from "@t3tools/client-runtime/kin/kinProfiles";
import type { KinAvatarView } from "@t3tools/client-runtime/kin/kinScreenState";
import { Image } from "expo-image";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { useAssetUrl } from "../../../state/assets";
import { useKinHostProfiles } from "../state/useKinProfiles";
import { KinAgentFace, KinFittedBlobatar, type KinFace } from "./KinAgentFace";

// `bar` matches the navigation bar's round back button, so a chat's face reads beside it.
const SIZE = { mini: 18, small: 28, bar: 44, regular: 40, large: 48, profile: 88 } as const;

/**
 * Who a chat is with. A person is the picture they chose, else their initials; an agent or a
 * group is the blobatar for its stable id. With `face`, an agent's face shows what it is doing.
 */
export function KinAvatar(props: {
  readonly avatar: KinAvatarView;
  /** `mini` leads an author line; `bar` sits beside a chat's title; `large` heads a details sheet. */
  readonly size?: keyof typeof SIZE;
  /** An agent's state on an open chat; without it the face is still, as in every list. */
  readonly face?: KinFace | undefined;
}) {
  const size = SIZE[props.size ?? "regular"];
  const { avatar } = props;
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants">
      {avatar.kind === "person" ? (
        <KinPersonAvatar avatar={avatar} size={size} />
      ) : avatar.kind === "agent" && props.face !== undefined ? (
        <KinAgentFace seed={avatar.seed} size={size} face={props.face} />
      ) : props.size === "bar" ? (
        <KinFittedBlobatar seed={avatar.seed} size={size} />
      ) : (
        <Blobatar name={avatar.seed} size={size} />
      )}
    </View>
  );
}

function KinPersonAvatar(props: { readonly avatar: KinAvatarView; readonly size: number }) {
  const { size } = props;
  const { environmentId, profiles } = useKinHostProfiles();
  const profile = profiles.find((one) => kinPersonSeed(one.personId) === props.avatar.seed);
  const pictureId = profile?.pictureId ?? null;
  const url = useAssetUrl(
    pictureId === null ? null : environmentId,
    pictureId === null
      ? null
      : { _tag: "attachment", attachmentId: pictureId, fileName: "picture" },
  );
  if (url !== null)
    return (
      <Image
        source={{ uri: url }}
        style={{ width: size, height: size, borderRadius: size / 2 }}
        contentFit="cover"
        cachePolicy="memory-disk"
      />
    );
  // Until the org's profiles load, a person with no name on the row is their colour alone.
  const name = profile?.displayName ?? props.avatar.name;
  const letters = name === undefined ? null : kinInitials(name);
  return (
    <View
      className="items-center justify-center"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: kinInitialsTone(props.avatar.seed),
      }}
    >
      {letters === null ? null : (
        <Text
          allowFontScaling={false}
          numberOfLines={1}
          className="font-t3-bold text-white"
          style={{ fontSize: kinInitialsFontSize(letters, size), lineHeight: size }}
        >
          {letters}
        </Text>
      )}
    </View>
  );
}
