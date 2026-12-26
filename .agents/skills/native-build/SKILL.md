---
name: native-build
description: Build and install Subby's native Android/iOS apps locally (no EAS) - dev builds, release APKs, LAN-server builds, iOS on a physical device, testing background tasks (store builds: the `release` skill). Use when building, prebuilding, installing on a phone or emulator, or when a native change (new native package, app.json plugin, config plugin) needs a rebuild.
---

# Native builds (local, no EAS)

- `expo-dev-client` is installed, so `pnpm run dev` / `expo start` targets the **Subby dev build**. Use `pnpm --filter @subby/mobile dev:go` (or press `s`) for Expo Go.
- `android/` and `ios/` are generated (Continuous Native Generation) and gitignored. Never edit them: change `app.json` or a config plugin instead.
- Build and install on a USB-connected phone or an emulator: `cd apps/mobile && pnpm android`. After native changes (new native package, `app.json` plugins), run `pnpm android:clean`.
- Rebuild only for native changes; JS changes hot-reload as usual.

## Android release builds
- **Release builds run R8** (minify and resource shrinking, from `expo-build-properties` in app.json; +~2 min): Java/Kotlin stack traces in logcat are obfuscated; read them with `$ANDROID_HOME/cmdline-tools/latest/bin/retrace` and `android/app/build/outputs/mapping/release/mapping.txt` of the same build. Debug builds aren't minified.
- **Release builds don't notice changes in `packages/shared` alone**: Gradle's JS bundle task only watches the app, so after a shared-only change run `./gradlew :app:createBundleReleaseJsAndAssets --rerun` first (or the APK ships the old bundle).
- **Gradle out of memory:** a fresh prebuild (e.g. in a new worktree, which has no `android/` of its own) can kill the daemon with "running out of JVM Metaspace" and no APK. Pass more on the command line instead of editing the generated `gradle.properties`: `./gradlew "-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1536m" assembleRelease …`.
- **`INSTALL_FAILED_VERSION_DOWNGRADE`:** the device has a higher versionCode (`install -d` doesn't help on a user build). To keep its data, set `android.versionCode` in `app.json` to the installed one, run `npx expo prebuild --platform android` (no `--clean`), put `app.json` back, then build.
- `./gradlew assembleRelease`: Gradle runs the Expo CLI directly, without pnpm's `NODE_PATH`, so Babel resolves presets from `apps/mobile/node_modules`. That's why `babel-preset-expo` and `@babel/plugin-transform-react-jsx` (named by NativeWind's preset) are direct devDependencies; keep them.
- **Standalone builds for a LAN server**: `app.config.js` adds `usesCleartextTraffic` (via `expo-build-properties`) only when `SUBBY_ALLOW_HTTP=1` is set during prebuild:
  `SUBBY_ALLOW_HTTP=1 npx expo prebuild --clean --platform android && (cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a)`
- **Signing:** release APKs are signed with the debug key unless `SUBBY_SIGNING=/path/to/upload.properties` is set during prebuild (`plugins/withReleaseSigning.js`: Gradle reads `storeFile`, `storePassword`, `keyAlias`, `keyPassword` from that file at build time; keystore and file live outside the repo). Debug-signed release APKs install over the dev build and keep the data; upload-signed ones don't.
- **Store builds** (upload key, version bump, artifact checks): the `release` skill.
- **Never install a local build on the family's Pixels:** they run Play's build since 2026-12-25 and update through Play only.
- **Before installing over an app whose data matters**, check the installed app's signer matches the APK's (debug key SHA-256 `fac61745…033b9c`). `dumpsys package` sometimes prints only a short hash, so pull it: `adb -s <serial> pull $(adb -s <serial> shell pm path baby.subby.app | grep base.apk | cut -d: -f2) /tmp/x.apk` and `apksigner verify --print-certs` both. A different signer means uninstalling, which loses the data: stop.

## Driving a phone over adb
- `adb connect` says "No route to host" though `nc -vz <ip> <port>` works: the running adb server is stuck. Start a second one instead of killing it (`ANDROID_ADB_SERVER_PORT=5038`). The current port: `dns-sd -L <service name> _adb-tls-connect._tcp local`.
- `uiautomator dump` fails while Home's sleep animation runs, and the old file stays: delete it first, or take a screenshot.
- A link or push with the process gone: Home key, `am kill baby.subby.app` (not `force-stop`: that blocks pushes), then `am start -a android.intent.action.VIEW -d subby:///sync`.

## iOS simulator
- Xcode 27 ships no Simulator.app (DeviceHub replaced it); a booted simulator runs headless, and `xcrun simctl io <udid> screenshot` still works.
- Build: `xcodebuild -workspace ios/Subby.xcworkspace -scheme Subby -configuration Debug -destination 'id=<udid>' -derivedDataPath ~/Library/Developer/Xcode/DerivedData/Subby-sim build`, then `xcrun simctl install <udid> …/Debug-iphonesimulator/Subby.app`, start Metro, and `xcrun simctl openurl <udid> "subby://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081"`.
- Start Metro for it without `CI=1` (it then ignores file changes): `npx expo start --dev-client --port 8082 < /dev/null`.
- Drive it with AXe (`brew install cameroncooke/axe/axe`): `axe tap -x <pt> -y <pt> --udid <udid>`, `axe type "…"`, `axe describe-ui` (labels and frames, in points: the iPhone 18 Pro is 402×874, screenshots are 3×). Prefer coordinates: labels often match several elements, and the dev menu sheet on first launch catches the first taps.
- Buttons and switches sometimes ignore `axe tap`: press slowly (`axe touch -x … -y … --down`, ~0.15 s, then `--up`). Long text gets cut off: type it in chunks of ~40 characters and compare with `axe describe-ui`.
- Join codes between the simulator and an Android phone (no camera): on the simulator, "Send the code instead" → Copy, then `xcrun simctl pbpaste <udid>`; on Android, open the same share sheet and read the `subby:…` text from `adb shell uiautomator dump`. Type it into the other device's paste field (`adb shell input text`, or AXe in chunks).
- Fresh onboarding: `simctl uninstall`, then `simctl keychain <udid> reset` (Keychain items outlive the uninstall). To simulate an iCloud restore of automatic backups, copy `Documents/backups/*` out of `simctl get_app_container <udid> baby.subby.app data` first and back into the new container after the reinstall, before the first launch.

## iOS on a device
Team `L33LRKM2NX`, automatic signing.
- `npx expo run:ios --device` can't register a new device or create its profile. For a new device, build once with:
  `cd ios && xcodebuild -workspace Subby.xcworkspace -scheme Subby -configuration Debug -destination 'id=<udid>' -allowProvisioningUpdates -allowProvisioningDeviceRegistration -derivedDataPath ~/Library/Developer/Xcode/DerivedData/Subby-device build`
  then `xcrun devicectl device install app --device <udid> ~/Library/Developer/Xcode/DerivedData/Subby-device/Build/Products/Debug-iphoneos/Subby.app`.
- Keep Xcode's output out of `ios/build`: Expo's codegen lives in `ios/build/generated`. A `-derivedDataPath build` once broke a rebuild until `pod install`, and its Swift package checkouts (with their own JS tests) broke typecheck and tests.
- Release builds print a harmless "command failed with exit code 0" line.
- A locked or absent device makes `-destination 'id=<udid>'` time out ("The device needs to be unlocked"). To compile without it (e.g. to check a native module builds), use `-destination 'generic/platform=iOS'` with the same derived data path; install later with `devicectl`.
- The device needs Developer Mode, and no Apple ID. "Unable to verify app" after an iPadOS update went away with an uninstall and reinstall.
- iOS keeps Keychain items (SecureStore) across an uninstall: turn sync off before deleting the app, or the reinstall comes back with the old sync identity.

## Background tasks
Background tasks don't run headless in dev-client builds (the headless runtime can't load the bundle from Metro). Test them in a release build. Release builds block `http://`, so test against an https server, or temporarily allow cleartext in the generated manifest.

## Local modules and Auto Backup (Android)
- `modules/subby-downloads` (Downloads via MediaStore), `modules/subby-backup` (the backup agent) and `modules/subby-background-time` (time to finish a sync after leaving the screen; Android and iOS) are autolinked from `modules/`: changing them needs a prebuild. Compile one alone with `./gradlew :subby-backup:compileReleaseKotlin`.
- `plugins/withAutoBackup.js` sets `android:backupAgent`, `fullBackupOnly` and our rule files (`res/xml/subby_*_rules.xml`); expo-secure-store's are off (`configureAndroidBackup: false`). After a prebuild, the manifest should show those and no `secure_store_*` rules.
- Testing Google's backup on a test phone (the Pixel 7, never the family's): `adb shell bmgr enabled`, `adb shell bmgr backupnow baby.subby.app` (the Backup screen's Google line then says today). A restore happens when the app is installed from Play on a phone with that Google account's backup.
- Waiting for a real overnight backup: `dumpsys backup` lists the full backup queue with each app's time. That time isn't proof of a backup: a Play update sets it too, and so does `bmgr backupnow`, and the app is due 24 h later. Proof is the date on Subby's Backup screen (none: our agent hasn't run since the install). `settings get secure backup_enabled` can say 0 with backup on; ask `bmgr enabled`.
- In Google's backup settings every app has a switch that deletes its backup: read the screen (`uiautomator dump`) again after each scroll, before any tap.

## Toolchain (Android)
JDK 17, Android SDK 36, build-tools 36.0.0, NDK 27.1.12297006 (Gradle fetches the NDK). `JAVA_HOME` and `ANDROID_HOME` must be set.
