internal import ClerkKit
internal import ClerkKitUI
internal import Combine
internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import SwiftUI
internal import UIKit

final class HybridT3Clerk: HybridT3ClerkSpec {
  @MainActor private static var configured = false

  func configure(publishableKey: String) throws -> any Promise<Void> {
    return .async { @MainActor in
      if !Self.configured {
        Clerk.configure(publishableKey: publishableKey)
        Self.configured = true
      }
      let clerk = Clerk.shared
      guard !clerk.isLoaded else { return }

      let (changes, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
      // Clerk publishes before assigning its client or environment. Recheck both on the main actor.
      let observation = clerk.objectWillChange.sink { continuation.yield(()) }
      let timeout = Task {
        try await Task.sleep(for: .seconds(10))
        continuation.finish()
      }
      defer {
        observation.cancel()
        timeout.cancel()
        continuation.finish()
      }

      var iterator = changes.makeAsyncIterator()
      while !clerk.isLoaded {
        guard await iterator.next() != nil else {
          try Task.checkCancellation()
          if !clerk.isLoaded {
            throw RuntimeError("Timed out loading Clerk session.")
          }
          return
        }
      }
    }
  }

  func presentSignIn() throws -> any Promise<Bool> {
    return .async { @MainActor in
      let clerk = try Self.requireClerk()
      if clerk.session != nil { return true }
      guard let presenter = Self.topViewController() else {
        throw RuntimeError("No view controller is available to present sign-in")
      }
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        let controller = AuthHostingController(onDismissed: { continuation.resume() })
        controller.rootView = AnyView(
          AuthView(
            mode: .signInOrUp,
            isDismissible: true,
            onAuthComplete: { [weak controller] in controller?.dismiss(animated: true) }
          )
          .environment(clerk)
          .modifier(T3ClerkThemeModifier())
        )
        controller.modalPresentationStyle = .pageSheet
        presenter.present(controller, animated: true)
      }
      return clerk.session != nil
    }
  }

  func presentAccount(
    connectPage: any HybridViewControllerSpec, onSignedIn: any Callback<(), Void>,
    onSignedOut: any Callback<(), Void>, onDismiss: any Callback<(), Void>
  ) throws {
    guard let page = connectPage as? HybridViewController else {
      throw RuntimeError("presentAccount needs a nitro-ui-renderer ViewController")
    }
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        guard Self.configured, let presenter = Self.topViewController() else {
          onDismiss.callAndForget(())
          return
        }
        let controller = AuthHostingController(onDismissed: { onDismiss.callAndForget(()) })
        controller.rootView = AnyView(
          AccountSheet(
            connectPage: page.viewController,
            signedIn: Clerk.shared.user != nil,
            onSignedIn: { onSignedIn.callAndForget(()) },
            onSignedOut: { [weak controller] in
              onSignedOut.callAndForget(())
              controller?.dismiss(animated: true)
            }
          )
          .environment(Clerk.shared)
          .modifier(T3ClerkThemeModifier())
        )
        controller.modalPresentationStyle = .pageSheet
        presenter.present(controller, animated: true)
      }
    }
  }

  func getToken(jwtTemplate: String) throws -> any Promise<String?> {
    return .async { @MainActor in
      guard let session = try Self.requireClerk().session else { return nil }
      return try await session.getToken(.init(template: jwtTemplate))
    }
  }

  func getUser() throws -> ClerkUser? {
    return MainActor.assumeIsolated {
      guard Self.configured, let user = Clerk.shared.user else { return nil }
      return ClerkUser(id: user.id, primaryEmail: user.primaryEmailAddress?.emailAddress)
    }
  }

  func signOut() throws -> any Promise<Void> {
    return .async { @MainActor in
      let clerk = try Self.requireClerk()
      // The profile's own Sign out row may have ended the session already.
      if clerk.session == nil { return }
      try await clerk.auth.signOut()
    }
  }

  @MainActor
  private static func requireClerk() throws -> Clerk {
    guard configured else { throw RuntimeError("Clerk is not configured") }
    return Clerk.shared
  }

  @MainActor
  private static func topViewController() -> UIViewController? {
    let window = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)
    var top = window?.rootViewController
    while let presented = top?.presentedViewController { top = presented }
    return top
  }
}

/// Reports every way the sheet can close: completion, the dismiss button and swipe-down.
private final class AuthHostingController: UIHostingController<AnyView> {
  private var onDismissed: (() -> Void)?

  init(onDismissed: @escaping () -> Void) {
    self.onDismissed = onDismissed
    super.init(rootView: AnyView(EmptyView()))
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    guard isBeingDismissed || presentingViewController == nil else { return }
    onDismissed?()
    onDismissed = nil
  }
}

/// Sign-in until a session exists, then the profile. Signing out from the profile closes the
/// sheet instead of flashing the sign-in form, like apps/mobile's SettingsAuthRouteScreen.
private struct AccountSheet: SwiftUI.View {
  @EnvironmentObject private var clerk: Clerk
  @Environment(\.clerkTheme) private var theme
  let connectPage: UIViewController
  let onSignedIn: () -> Void
  let onSignedOut: () -> Void
  @State private var hasBeenSignedIn: Bool

  init(
    connectPage: UIViewController, signedIn: Bool, onSignedIn: @escaping () -> Void,
    onSignedOut: @escaping () -> Void
  ) {
    self.connectPage = connectPage
    self.onSignedIn = onSignedIn
    self.onSignedOut = onSignedOut
    _hasBeenSignedIn = State(initialValue: signedIn)
  }

  var body: some SwiftUI.View {
    Group {
      if hasBeenSignedIn {
        UserProfileView(isDismissible: true)
          .userProfileRows([
            UserProfileCustomRow(
              route: "t3-connect", title: "T3 Connect", icon: .system(name: "globe"))
          ])
          .userProfileDestination { (_: String) in
            HostedPage(controller: connectPage)
              .background(theme.colors.muted)
              .navigationTitle("T3 Connect")
              .navigationBarTitleDisplayMode(.inline)
          }
      } else {
        AuthView(
          mode: .signInOrUp, isDismissible: true,
          onAuthComplete: {
            hasBeenSignedIn = true
            onSignedIn()
          })
      }
    }
    .onChange(of: clerk.user?.id) { userId in
      if userId == nil, hasBeenSignedIn { onSignedOut() }
    }
  }
}

/// A React root rendered into a view controller, shown as a pushed page; it has one parent at a time.
private struct HostedPage: UIViewControllerRepresentable {
  let controller: UIViewController

  func makeUIViewController(context: Context) -> UIViewController {
    controller.willMove(toParent: nil)
    controller.view.removeFromSuperview()
    controller.removeFromParent()
    return controller
  }

  func updateUIViewController(_ controller: UIViewController, context: Context) {}
}

/// apps/mobile's clerk-theme.json, light and dark.
private struct T3ClerkThemeModifier: ViewModifier {
  @Environment(\.colorScheme) private var colorScheme

  func body(content: Content) -> some SwiftUI.View {
    content.environment(\.clerkTheme, colorScheme == .dark ? Self.dark : Self.light)
  }

  private static func hex(_ value: UInt32) -> SwiftUI.Color {
    SwiftUI.Color(
      red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255,
      blue: Double(value & 0xFF) / 255)
  }

  private static let design = ClerkTheme.Design(borderRadius: 18)

  private static let light = ClerkTheme(
    colors: .init(
      primary: hex(0x1b4ed8), background: hex(0xfcfcfc), input: hex(0xffffff),
      danger: hex(0xc10007), success: hex(0x059669), warning: hex(0xbb4d00),
      foreground: hex(0x27272a), mutedForeground: hex(0x71717b),
      primaryForeground: hex(0xffffff), inputForeground: hex(0x27272a), neutral: hex(0xfafafa),
      ring: hex(0x1b4ed8), muted: hex(0xfafafa), shadow: hex(0x000000), border: hex(0xe4e4e7)),
    design: design)

  private static let dark = ClerkTheme(
    colors: .init(
      primary: hex(0x346bf1), background: hex(0x0a0a0a), input: hex(0x111111),
      danger: hex(0xff6467), success: hex(0x34d399), warning: hex(0xffb900),
      foreground: hex(0xf5f5f5), mutedForeground: hex(0x818181),
      primaryForeground: hex(0xffffff), inputForeground: hex(0xf5f5f5), neutral: hex(0x111111),
      ring: hex(0x346bf1), muted: hex(0x111111), shadow: hex(0x000000), border: hex(0x191919)),
    design: design)
}
