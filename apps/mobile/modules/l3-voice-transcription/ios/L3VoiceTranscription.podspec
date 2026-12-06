Pod::Spec.new do |s|
  s.name = 'L3VoiceTranscription'
  s.version = '1.0.0'
  s.summary = 'Local recording conversion for L3 Code dictation.'
  s.author = { 'luinbytes' => '42706009+luinbytes@users.noreply.github.com' }
  s.homepage = 'https://github.com/luinbytes/l3code'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'AudioToolbox'
end
