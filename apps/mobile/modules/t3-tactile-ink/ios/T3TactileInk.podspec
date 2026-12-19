Pod::Spec.new do |s|
  s.name = 'T3TactileInk'
  s.version = '1.0.0'
  s.summary = 'Pressure-sensitive drawing with Core Haptics for T3 Code mobile.'
  s.description = 'Captures finger and Pencil strokes and plays a paper texture as the tip moves.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '*.swift'
  s.frameworks = 'CoreHaptics', 'AVFoundation', 'UIKit'
end
