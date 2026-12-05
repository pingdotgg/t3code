import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListRow } from "../../../components/ui/ListRow";
import type { SettingsTarget } from "../settings-environment-filter";

/** A server's API keys and secret providers, under its section on the Providers page. */
export function KeysEntryRow({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <View className="border-t border-border-subtle">
      <ListRow
        icon={{ ios: "key.fill", android: "lock" }}
        label={gt`API keys and secrets`}
        description={gt`Agent variables, 1Password and Bitwarden`}
        onPress={() =>
          navigation.navigate("SettingsKeys", { environmentId: environment.environmentId })
        }
      />
    </View>
  );
}
