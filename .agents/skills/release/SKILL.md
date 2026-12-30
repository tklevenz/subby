---
name: release
description: Make a store release of the Subby app - version bump, preflight checks, the upload-signed Android .aab for Play Console, the iOS archive for App Store Connect, checks on the built artifact, tags and follow-up. Use when the user asks for a store build, an upload to a Play or TestFlight/App Store track, a new versionCode or build number, or the launch release (LAUNCH.md R1-R6).
---

# Store release

The user uploads and submits in Play Console and App Store Connect; the agent never does (no console access). The agent prepares, builds, checks the artifact and says where it is. Local device builds are the `native-build` skill.

## 1. Preflight
Stop and tell the user if any of these fails.
- On `main`, clean tree, pushed. CI green for HEAD (there's no `gh`; the repo is public):
  `curl -s "https://api.github.com/repos/tklevenz/subby/actions/runs?head_sha=$(git rev-parse HEAD)" | jq -r '.workflow_runs[] | "\(.status) \(.conclusion)"'`
- `cd apps/mobile && npx expo install --check`.
- Licenses: if `pnpm-lock.yaml` changed since the platform's last release tag (`git diff --quiet android-<prev>..HEAD -- pnpm-lock.yaml`; no tag yet = run it), run `node scripts/licenses.mjs` in `apps/mobile` and commit `assets/licenses.json`.
- Server first: if the app needs server changes that aren't on `sync.subby.baby` yet, deploy them before the build reaches anyone (`apps/server/deploy/production/deploy.sh`, see `server-ops`).
- Never prebuild a store build with `SUBBY_ALLOW_HTTP`.

## 2. Version (`apps/mobile/app.json`)
- `expo.version`: what users see (versionName / CFBundleShortVersionString). Ask the user before every production-bound build, before building: a promoted build keeps its name (1.0.0 was the launch, 1.0.1 is vc20). The next iOS build shares it.
- `expo.android.versionCode`: +1 for every Play upload, any track. Play never accepts a number twice, even for a deleted release.
- `expo.ios.buildNumber` (a string; unset means "1"): must grow with every upload of the same version. Set it explicitly.
- Commit the bump before building (`chore(mobile): versionCode N for <track>`), so every artifact matches a commit.

## 3. Android: upload-signed .aab
```
cd apps/mobile
SUBBY_SIGNING=$HOME/subby-signing/upload.properties npx expo prebuild --clean --platform android --no-install
(cd android && ./gradlew bundleRelease)
```
Output: `android/app/build/outputs/bundle/release/app-release.aab`. Check it before handing it over:
- Signer is the upload key: `keytool -printcert -jarfile <aab> | grep SHA256` must show `12:4F:FF:24:…:59:A7`. Anything else (the debug key) and Play rejects it.
- Manifest: `M=$(find android/app/build/intermediates -path '*release*' -name AndroidManifest.xml | grep -E 'bundle_manifest|packaged_manifests|merged_manifest' | head -1)`, then `grep -oE 'com.android.vending.BILLING|usesCleartextTraffic="[a-z]+"|android:versionCode="[0-9]+"|android:versionName="[^"]+"' "$M"`: BILLING present, no `usesCleartextTraffic="true"`, the version from step 2. Also no `RECORD_AUDIO` or `SYSTEM_ALERT_WINDOW` (`grep -c 'RECORD_AUDIO\|SYSTEM_ALERT_WINDOW' "$M"` is 0): `expo-image-picker` and Expo's template add them, and `android.blockedPermissions` in app.json takes them out (they'd show on the Play listing and in Data safety).
- Push: the prebuild must not print `has no Android app baby.subby.app; building without push` (`google-services.json` missing or wrong).
- R8 (on since vc20, `expo-build-properties` `enableMinifyInReleaseBuilds`/`enableShrinkResourcesInReleaseBuilds`): the bundle carries its mapping file (`unzip -l <aab> | grep proguard.map` shows `BUNDLE-METADATA/com.android.tools.build.obfuscation/proguard.map`), which Play uses to deobfuscate crash reports; no separate upload. Keep `android/app/build/outputs/mapping/release/mapping.txt` of each store build (e.g. `~/Desktop/subby-<version>-vc<n>-mapping.txt`) to read obfuscated stack traces from logcat. A dependency change can need a keep rule: R8 fails the build on a missing class (`missing_rules.txt` next to the mapping), but reflection only fails at run time, so a release with new native code gets the device pass in R6.

The user uploads it: Play Console → Testing (internal/closed) or Production → Create release.

**Afterwards, `android/` is prebuilt with the upload key.** Prebuild without `SUBBY_SIGNING` before the next local dev or test build. The family's Pixels run Play's build (since 2026-12-25) and update through Play only: never sideload onto them, whatever the signature (it would mean uninstalling and losing data).

## 4. iOS: archive for App Store Connect
Done this way for 1.0.0 (1), 2026-12-21:
```
cd apps/mobile && npx expo prebuild --clean --platform ios
cd ios && xcodebuild -workspace Subby.xcworkspace -scheme Subby -configuration Release \
  -destination 'generic/platform=iOS' -archivePath ~/Library/Developer/Xcode/Archives/Subby-<version>-<buildNumber>.xcarchive -allowProvisioningUpdates archive
```
- The archive is development-signed. Upload: the user opens it in Xcode (Window → Organizer; an archive at the top of `Archives/` instead of a dated folder may not be listed: double-click the `.xcarchive`) → Distribute App → App Store Connect → Upload; Xcode re-signs for distribution. "Upload Symbols Failed" warnings for `hermesvm`, `React`, `ReactNativeDependencies`, `SDWebImage`, `ExpoCameraBarcodeScanning`, `ExpoImageManipulator` are harmless: they ship prebuilt without dSYMs.
- **Export compliance** (answered for build 1): yes, standard algorithms besides Apple's own; France isn't a storefront (it would need the ANSSI declaration, LAUNCH.md L6), so no documentation. Asked again on every build until `ios.infoPlist` carries the answer (after L6, with Apple's key).
- Push needs nothing: `apps/server/src/push/apns.ts` tries production APNs, then the sandbox.
- In-app purchase review screenshot (1170×2532, the iPhone 17e simulator): a throwaway local server (`MODE=hosted TEST_PURCHASES=1 PORT=8787 BLOB_STORE=disk`, its own database in the dev Postgres, `npx tsx src/main.ts`), a fresh dev build, `xcrun simctl status_bar <udid> override --time 9:41 …`, the dev menu's "Tools button" off, onboarding → Set up sync → "Use your own server" `http://localhost:8787`, then the Sync screen's trial card. Hide the "Test store: nothing is charged." line for the shot by a temporary edit in `SyncAccess.tsx` (revert it). Last one: `~/Desktop/subby-iap-sync_family.png` (2026-12-01).
- **App Store Connect, as of 2026-12:** the required screenshot slot is the 6.3" iPhone with Dynamic Island (1206×2622 or 1179×2556; `docs/store/shots/compose.mjs` renders 1206×2622); an optional product page header (5244×2950 or 3840×1646, no text, key art in the middle; also from `compose.mjs`); DAC7 seller details (Business) must be filled in before Submit works; a stale draft submission holding only in-app purchases blocks Submit until the version is added to it.
- **App Review 2.1 "Information Needed"** came for the first submission: a screen recording on a physical device from launch through the main flows and the purchase, plus written answers (purpose, setup, external services, regions, regulation, IAP), which also go in the Notes field (`docs/store/forms.md` has them). `devicectl device capture screen-record` doesn't support the iPhone SE (3rd gen): the iPhone's own screen recording, then cut passphrases, recovery words and Apple Account password prompts out with ffmpeg by time (`trim` + `concat`: the recording has a variable frame rate, so `select` + `setpts=N/…` squeezes it).
- **After any App Review rejection ("Unresolved Issues"), replying in the thread is not enough.** The submission stays out of the queue until it's resubmitted: in App Store Connect → App Review, open the submission, make the changes it needs (Notes, build, metadata) and press Resubmit. Then check that the status reads "Waiting for Review". 1.0's 2.1 reply (2026-12-22) sat as "Unresolved Issues" for over a week because only the reply went in. Whenever a review seems slow, ask the user for the exact status before assuming it's queued.
- Purchases: TestFlight builds buy in the sandbox, so production must keep `APPLE_ALLOW_SANDBOX=1` while TestFlight is in use (R0).

## 5. After the upload
- Tag the bump commit and push the tag: `git tag -a android-<versionCode> -m "<version> (<track>)"` or `ios-<buildNumber>`.
- Note in `LAUNCH.md` what went where (ticket, track, number).
- Before production: "What's new" in all eight store languages in `docs/store/forms.md` (max 500 characters each). The user promotes the internal release in Play Console; managed publishing is on, so an approved release only goes live when they press Publish.
- If the iPad is next, it needs a fresh dev-signed prebuild (`native-build`) until it moves to the App Store build. The Pixels get theirs from Play.

## Launch release only (the first production release)
Work through `LAUNCH.md` R0-R6 as written there; it's the source of truth. Easy to forget:
- R0: remove `APPLE_ALLOW_SANDBOX` on production, unless TestFlight or Xcode builds still buy.
- R5: "what's new" in all seven languages (A14), Play's limit is 500 characters.
- R6: the smoke test runs on the build the stores deliver, not a local one.
