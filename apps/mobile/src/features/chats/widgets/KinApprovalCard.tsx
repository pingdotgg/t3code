import { KIN_RETIRED_APPROVAL_NOTICE } from "@t3tools/client-runtime/kin/kinApprovalPresentation";

import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";

export function KinApprovalCard() {
  return (
    <View className="gap-1.5 rounded-[20px] border border-border bg-card-alt p-4">
      <Text textRole="headline" className="font-t3-bold text-foreground">
        Approval
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {KIN_RETIRED_APPROVAL_NOTICE}
      </Text>
    </View>
  );
}
