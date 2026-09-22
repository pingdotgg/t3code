require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'T2TerminalNative'
  s.version = package['version']
  s.summary = 'Native terminal surface for T2 Code mobile.'
  s.description = 'Native terminal surface bridge used by the T2 Code React Native app.'
  s.homepage = 'https://t2tools.com'
  s.license = { :type => 'UNLICENSED' }
  s.author = { 'W3 Dev LLC' => 'hello@t2tools.com' }
  s.platforms = { :ios => '16.1' }
  s.source = { :path => '.' }
  s.source_files = 'ios/**/*.{h,m,mm,swift}'
  s.vendored_frameworks = 'Vendor/libghostty-vt/ghostty-vt.xcframework'
  # libghostty-vt has no x86_64 simulator slice, so a simulator build for every
  # architecture (EAS's generic destination) fails to resolve it.
  s.pod_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.user_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.frameworks = 'UIKit'
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
end
