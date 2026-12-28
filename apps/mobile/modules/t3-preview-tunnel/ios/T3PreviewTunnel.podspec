Pod::Spec.new do |s|
  s.name = 'T3PreviewTunnel'
  s.version = '1.0.0'
  s.summary = 'Webview whose localhost is another T3 Code environment.'
  s.description = "Loads an environment's loopback pages on the device through the server's preview tunnel, keeping their localhost origin."
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  # The E2EE forwarder runs TLS over the tunnel's WebSocket bytes, which Apple's TLS can't do.
  # CocoaPods has no release past 3.6.2, so app.config.ts names this one's podspec.
  s.dependency 'OpenSSL-Universal', '3.6.5000'
end
