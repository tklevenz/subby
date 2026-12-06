Pod::Spec.new do |s|
  s.name           = 'SubbyBackgroundTime'
  s.version        = '1.0.0'
  s.summary        = 'Background time to finish a sync after the app leaves the screen'
  s.description    = s.summary
  s.license        = 'MIT'
  s.author         = 'Subby'
  s.homepage       = 'https://subby.baby'
  s.platforms      = { :ios => '17.0' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
