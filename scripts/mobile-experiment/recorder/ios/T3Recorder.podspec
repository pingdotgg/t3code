Pod::Spec.new do |s|
  s.name = 'T3Recorder'
  s.version = '1.0.0'
  s.summary = 'Native half of the mobile:experiment recorder. Only test builds link it.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.source_files = '*.mm'
  # Nothing calls it, so the linker would otherwise drop it.
  s.user_target_xcconfig = { 'OTHER_LDFLAGS' => '$(inherited) -ObjC' }
end
