internal import ClerkKit
internal import ClerkKitUI
internal import Foundation
internal import NitroModules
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
      // The stored client loads asynchronously; wait so a restored session is visible.
      for _ in 0..<100 where !Clerk.shared.isLoaded {
        try await Task.sleep(nanoseconds: 100_000_000)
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
        )
        controller.modalPresentationStyle = .pageSheet
        presenter.present(controller, animated: true)
      }
      return clerk.session != nil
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
      try await Self.requireClerk().auth.signOut()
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
