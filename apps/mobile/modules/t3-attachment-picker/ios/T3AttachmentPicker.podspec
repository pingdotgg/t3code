Pod::Spec.new do |s|
  s.name           = 'T3AttachmentPicker'
  s.version        = '1.0.0'
  s.summary        = 'Native attachment sheet for T3 Code: recent photos, live camera, document scanner, and sheet detents.'
  s.author         = 'T3 Tools'
  s.homepage       = 'https://t3tools.com'
  s.platforms      = { :ios => '18.0' }
  s.source         = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'AVFoundation', 'Photos', 'PhotosUI', 'VisionKit', 'PDFKit'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.source_files   = '**/*.swift'
end
