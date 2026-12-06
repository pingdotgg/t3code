require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'L3TerminalNative'
  s.version = package['version']
  s.summary = 'Native terminal surface for L3 Code mobile.'
  s.description = 'Native terminal surface bridge used by the L3 Code React Native app.'
  s.homepage = 'https://github.com/luinbytes/l3code'
  s.license = { :type => 'UNLICENSED' }
  s.author = { 'luinbytes' => '42706009+luinbytes@users.noreply.github.com' }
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
