import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { HandoffForm } from "./HandoffRequestCard.tsx";

export function ThreadHandoffSheet() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadHandoff"];
  return (
    <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={20} background={theme.sheet}>
      <View layout={{ gap: 16 }}>
        <HandoffForm
          threadRef={params}
          onClose={() => {
            if (navigation.isFocused()) navigation.goBack();
          }}
        />
      </View>
    </ScrollPage>
  );
}
