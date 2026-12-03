require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'T3TerminalNative'
  s.version = package['version']
  s.summary = 'Native terminal surface for T3 Code mobile.'
  s.description = 'Native terminal surface bridge used by the T3 Code React Native app.'
  s.homepage = 'https://t3tools.com'
  s.license = { :type => 'UNLICENSED' }
  s.author = { 'T3 Tools' => 'hello@t3tools.com' }
  s.platforms = { :ios => '16.1' }
  s.source = { :path => '.' }
  s.source_files = 'ios/**/*.{h,m,mm,swift}'
  vt_prototype = ENV['T3_IOS_TERMINAL_VT'] == '1'
  s.vendored_frameworks = vt_prototype ?
    'Vendor/libghostty-vt/ghostty-vt.xcframework' : 'Vendor/libghostty/GhosttyKit.xcframework'
  # libghostty has no x86_64 simulator slice, so a simulator build for every
  # architecture (EAS's generic destination) fails to resolve GhosttyKit.
  pod_config = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  pod_config['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = '$(inherited) T3_TERMINAL_VT' if vt_prototype
  s.pod_target_xcconfig = pod_config
  s.user_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.frameworks = vt_prototype ? ['UIKit'] : ['IOSurface', 'Metal', 'MetalKit', 'QuartzCore', 'UIKit']
  s.libraries = 'c++', 'z'
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
end
