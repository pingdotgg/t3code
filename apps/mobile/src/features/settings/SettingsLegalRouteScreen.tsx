import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";

const LEGAL_DOCUMENT_BASE_URL = "https://github.com/luinbytes/l3code/blob/main";
// Preserve the upstream product name when the rebrand codemod runs.
const upstreamProduct = "T\u0033 Code";
const upstreamCompany = "T3 Tools, Inc.";

export function SettingsLegalRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();

  return (
    <View className="flex-1 bg-sheet">
      <SheetHeader
        title={gt({ context: "legal documents page title" })`Legal`}
        onClose={() => navigation.goBack()}
      />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={gt`Unofficial fork based on the ${{ upstreamProduct }} source code, not affiliated with ${{ upstreamCompany }}`}
        >
          <SettingsRow
            icon="doc.text"
            label={gt`License`}
            onPress={() => void tryOpenExternalUrl(`${LEGAL_DOCUMENT_BASE_URL}/LICENSE`)}
          />
          <SettingsRow
            icon="doc.text"
            label={gt`Notice`}
            onPress={() => void tryOpenExternalUrl(`${LEGAL_DOCUMENT_BASE_URL}/NOTICE`)}
          />
        </SettingsSection>
      </ScreenScrollView>
    </View>
  );
}
