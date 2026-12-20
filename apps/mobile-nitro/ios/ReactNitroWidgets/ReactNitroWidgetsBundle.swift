import SwiftUI
import WidgetKit

@main
struct ReactNitroWidgetsBundle: WidgetBundle {
  var body: some Widget {
    AgentActivityWidget()
    if #available(iOS 17, *) {
      SubscriptionUsageWidget()
      HomeWidget()
    }
    if #available(iOS 16.2, *) {
      AgentActivityLiveActivity()
    }
  }
}
