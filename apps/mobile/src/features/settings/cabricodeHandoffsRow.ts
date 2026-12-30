import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";

import { newHandoffCountAtom } from "../cloud/cabricodeMultiplayer";

/** The way into the handoffs from Settings, for people who are signed in. */
export function useCabriCodeHandoffsRow() {
  const gt = useGT();
  const navigation = useNavigation();
  const count = useAtomValue(newHandoffCountAtom);
  return count === null
    ? []
    : [
        {
          id: "handoffs",
          icon: "bubble.left.and.bubble.right" as const,
          label: gt`Handoffs`,
          ...(count > 0 ? { value: String(count), valuePosition: "trailing" as const } : {}),
          onPress: () => navigation.navigate("Handoffs"),
        },
      ];
}
