Pod::Spec.new do |s|
  s.name           = 'L3ComposerEditor'
  s.version        = '1.0.0'
  s.summary        = 'Native attributed composer editor for L3 Code mobile.'
  s.description    = 'UIKit-backed rich text composer with atomic skill and file tokens.'
  s.author         = { 'luinbytes' => '42706009+luinbytes@users.noreply.github.com' }
  s.homepage       = 'https://github.com/luinbytes/l3code'
  s.platforms      = {
    :ios => '16.4',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  # Swift/Objective-C compatibility
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
