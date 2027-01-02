internal import AVFoundation
internal import Foundation
internal import NitroModules
internal import UIKit

extension HybridT3UIKit {
  func videoPoster(url: String, maxEdge: Double) throws -> any Promise<ArrayBuffer> {
    return .async {
      guard let target = URL(string: url) else { throw URLError(.badURL) }
      let generator = AVAssetImageGenerator(asset: AVURLAsset(url: target))
      generator.appliesPreferredTrackTransform = true
      generator.maximumSize = CGSize(width: maxEdge, height: maxEdge)
      let (image, _) = try await generator.image(at: .zero)
      guard let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: 0.8) else {
        throw URLError(.cannotDecodeContentData)
      }
      return try ArrayBuffer.copy(data: jpeg)
    }
  }
}
