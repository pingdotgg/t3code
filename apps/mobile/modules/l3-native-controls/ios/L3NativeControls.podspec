Pod::Spec.new do |s|
  s.name           = 'L3NativeControls'
  s.version        = '1.0.0'
  s.summary        = 'Native UIKit controls for L3 Code mobile.'
  s.description    = 'UIKit-backed controls that match native iOS navigation chrome.'
  s.author         = { 'luinbytes' => '42706009+luinbytes@users.noreply.github.com' }
  s.homepage       = 'https://github.com/luinbytes/l3code'
  s.platforms      = {
    :ios => '18.0',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.resource_bundles = { 'L3NativeControlIcons' => ['Resources/Icons/pull-request*.png', 'Resources/Icons/issue*.png'] }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
