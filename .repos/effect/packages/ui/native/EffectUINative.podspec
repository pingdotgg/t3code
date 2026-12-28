require 'json'
package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'EffectUINative'
  s.version = package['version']
  s.summary = package['description']
  s.homepage = package['homepage']
  s.license = package['license']
  s.author = 'Effect'
  s.source = { :git => package['repository']['url'], :tag => s.version.to_s }
  s.ios.deployment_target = '15.1'
  s.osx.deployment_target = '14.0'
  s.ios.source_files = 'ios/*.mm'
  s.osx.source_files = 'macos/*.mm'
  install_modules_dependencies(s)
end
