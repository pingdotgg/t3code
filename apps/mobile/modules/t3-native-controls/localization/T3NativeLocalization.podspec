Pod::Spec.new do |s|
  s.name = 'T3NativeLocalization'
  s.version = '1.0.0'
  s.summary = 'Resolve UIKit strings using the language displayed by T3 Code.'
  s.homepage = 'https://t3tools.com'
  s.author = 'T3 Tools'
  s.license = { :type => 'MIT' }
  s.platform = :ios, '16.1'
  s.source = { :path => '.' }
  s.source_files = '*.swift'
  s.swift_version = '5.9'
end
