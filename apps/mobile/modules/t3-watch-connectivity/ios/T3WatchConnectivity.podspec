Pod::Spec.new do |s|
  s.name           = 'T3WatchConnectivity'
  s.version        = '1.0.0'
  s.summary        = 'Apple Watch bridge for T3 Code mobile.'
  s.description    = 'Sends the thread inbox to the T3 Code watch app and receives replies from it.'
  s.author         = 'T3 Tools'
  s.homepage       = 'https://t3tools.com'
  s.platforms      = {
    :ios => '18.0',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'WatchConnectivity'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
