---
paths:
  - "packages/shared/src/crypto/**"
  - "packages/shared/src/sync/**"
  - "apps/mobile/features/sync/**"
  - "apps/mobile/app/sync/**"
  - "apps/mobile/components/{SyncAccess,ServerChoice,QrCode}.tsx"
  - "apps/server/src/{families,keys,sync,auth,invites}/**"
  - "apps/server/test/client.ts"
---

# Sync and crypto (shared, app client)

Server side: `server.md`. `apps/server/test/client.ts` is a full simulated app and the reference for the mobile engine.

`apps/mobile/features/sync/sync.e2e.test.ts` runs the app's real sync code (engine, pairing, apply, photos, keystore, stores on the in-memory database) against the real server on a throwaway database, with a `TestClient` as the other phone. Its tests run in order, as one family's story. A change to how the app syncs gets a step there; each rule it checks was confirmed by breaking it (LWW on pull, settling only unchanged rows, read-only pulls, merge-join, `heal`'s grants and rotation).

## Trust model: what every change must keep
The server is untrusted. Phones believe only what the signed device log and their own keys prove; a server may drop, replay or invent anything it stores, and must never be able to make a phone accept, lose or reveal data.
- **Device log** (`deviceLog`, `subby/devicelog/v1`): signed, hash-chained membership plus every key epoch's commitment (`keyHash = epochKeyHash(epoch, key)`). Every client verifies it.
  - Sealed boxes are anonymous, so a server could seal a key of its own: open keys only with `openFamilyKey` (checks the commitment), and take the current epoch from the log (`state.epoch`), never from the server.
  - Never accept a log older than the one already seen (`assertLogContinues` against `settings.sync.logSeen`): a prefix could hide a removal or a newer epoch.
  - Only devices start epochs, one at a time; the recovery key can only `add`. A removal or a replaced or cleared recovery key owes a rotation (`state.rotationDue`).
  - `epoch` entries carry `closedSeq`; older epochs' records end there (`withinEpoch`), so a removed phone writing with a key it still has is refused. Signed only when set, so older entries keep their signatures. Known limit: a phone that joins later can't tell such records from genuine history.
  - Grants and rotations seal only to public keys from the verified log.
- **Records:** metadata is bound as AAD (`envelope`). Tombstones carry a sealed empty body, so the server can't delete on its own; unsealed ones (older apps) are skipped.
- **A server can't make a phone drop an edit:** a stale push's row is marked synced only if a returned version (`PushResponse.newer`) beats it or is the very same version, and that version opens and passes the body check first (`settlePush`, `openAll`). Otherwise the row stays pending. There's no re-pull from 0.
- **Pulled records are refused** (skipped, not written) when their seq is outside the page asked for, their epoch closed before them, their epoch was already pulled to its end (`pulledEpochs`: only goes up, reset with the family), or they're below a restore floor (`belowFloors`). A page applies only the newest version per id (`newestOnly`) and phone names keep their versions (`nameVersions`), so a replayed copy never wins. A page that doesn't move forward, or claims more without ending at its last record (`pageContinues`), fails the run.
- **One bad record never stops sync:** skip what doesn't open or validate. Only a record of an epoch without a key fails the run (the next run fetches the key).
- **Bounded work for a hostile server:** the restore count only goes up and a phone resyncs at most once per 6 hours (`resyncedAt`); pushed ids the server answers neither way are held for the run, so a push can't loop.
- **Real store purchases go only to the official server** (`isOfficialServer`, `canBuyOn`): a purchase token moves the unlock to whoever presents it.
- Crypto: `@noble/*` and `@scure/bip39` only. React Native sets the random source (`setRandomSource` with `expo-crypto`; `keystore.ts` does it on import). The signature verifier is swappable (`setSignatureVerifier`, the server uses OpenSSL): a replacement may be stricter than noble's ZIP-215 rules, never looser.

## Data rules
- `protocol.ts` is the HTTP contract, shared by server and app. zod 4: `z.uuid()` and `.loose()`, not `z.string().uuid()` and `.passthrough()`.
- `merge`: last-writer-wins with a device-id tie-break, the same rule on server and client. It goes by phone clocks, so: the server refuses records more than `MAX_CLOCK_AHEAD_MS` (a day) ahead, the app re-dates pending rows from the future before pushing (`redateFutureEdits`), and a clock off by over 5 minutes is shown (`clockOff`).
- **Keep the pulled-body check lenient.** `isValidBody` uses `LenientPayloadSchema` (field types, not values) and must accept everything the strict schema does: a refused record is skipped for good (`lastSeq` moves on). Bodies are written as checked (`validBody`: a null optional field arrives as missing); unknown record kinds return null, so older apps skip them.
- Device-local, never synced: photo files (`photoUri`) and Baby Buddy import refs.
- **Photos:** an encrypted blob with its own key, referenced as `photoBlob: {id, key}` inside the encrypted record. Stores clear `photoBlob` whenever `photoUri` changes; uploading doesn't bump the row's version. Downloads take only UUID ids (they come from another phone's record). `SyncRecord.blobs` lists a record's blob ids (outside the AAD) so the server can delete unused ones. Blob transfers use `expo/fetch`. `queueUnsyncedPhotos` runs only when the family changes: run every time, it would re-push a photo that stays local forever.
- **Nothing blocks sync:** rows too large for `MAX_RECORD_DATA` stay pending and are skipped (`tooLarge`); photos over `MAX_BLOB_BYTES`, or refused (403 allowance full, 413), stay on the phone and the entry syncs without them; a 429 on a photo waits for the next run; pushes are split under `MAX_REQUEST_BYTES` (`pushChunks`).
- **Merge-join pulls before it pushes** (`settings.sync.merging`), so rows the family already has take the server's copy of the same millisecond (`clientApplies`), and only pending rows forget their photo references. Pushing first won every tie (the newest phone has the highest device id) and spread that phone's device-local gaps to everyone.
- A `readOnly` phone skips pushing (a 402 mid-run means the same) and keeps pulling; its entries stay pending until it's unlocked. Logging is never blocked.

## App client (`apps/mobile/features/sync/`)
- Keep new code in the right module: `state.ts` (`useSyncStore`, settings), `live.ts` (WebSocket), `apply.ts` (open, check and write pulled records), `pending.ts`, `records.ts` (row ↔ body), `photos.ts`, `family.ts` (pairing, removal, recovery), `access.ts` (payments), `inactivity.ts`, `background.ts`, `engine.ts` (the rest). `engine.ts` imports `family.ts`, which imports it back (functions only). A run returns whether to run again; no hidden flags.
- **A phone that joins again** (storage cleared, reinstalled) is a new member; its old entry can never sync again. Each run removes the entries `formerSelves` (shared) finds, then `restoreQuietly` moves the unlock over: members that joined earlier with this phone's signing key (iOS keeps the identity in the keychain across reinstalls) or its `installTag` (Android: a hash of `ANDROID_ID`, published on the phone's own encrypted `device` record; a tag on a record another phone wrote never counts). The label `subby/installtag/v1` is frozen. A phone whose old entry predates tags (before versionCode 9) isn't recognised: after its unlock is moved from a phone in this family, the app asks whether that phone is still in use instead.
- `keystore.ts`: identity seed and family keys in SecureStore with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` (never in an iOS backup or on another phone); `kl.dbKey` stays `AFTER_FIRST_UNLOCK`, so a restored backup brings the data. `deviceIdentity()` never makes up a seed: a missing one throws `IdentityLostError` ("join again"). Only setup, join and recovery call `ensureDeviceIdentity()`. To test on the simulator, delete the `cku` items from its keychain db (`simctl keychain reset` takes the database key too).
- **Every request has a time limit** (`TIMEOUTS` in `api.ts`): React Native's Android HTTP client has none, so a stalled connection hung a run (and every later `syncNow`) until the app was killed. 60 s plus the request's size at 16 KB/s, uploads at most 5.5 min (the server gives up after 5); a photo download gets its size's time once the headers say it. A timeout is `SyncHttpError(0)` like no connection, so it's retried with backoff. `SyncSession.abort()` cancels a session's requests, in flight and later, with `SyncCancelled` (never reported or retried). New requests go through `call()` or `raw()`, never a bare `fetch`.
- **Turning sync off** (`turnOffSync`) cancels the session (`cancelSession`: every session handed out until `dropSession` is cancelled), waits for the run going on, then leaves the family with a session of its own and forgets everything. Meanwhile no run starts, and setting up or joining waits (`syncSettled`). A run's settings writes name the family they're for (`saveSync(patch, familyId)`), so one that arrives late never lands on the next family's settings. Keep it that way for new writes in a run.
- `syncNow` is serialized: verify the log (`refreshMembers`), refresh keys, `heal`, push pending rows in batches of 500 (marked synced only if unchanged since read), pull since `lastSeq` and apply in one transaction, download photos. Own echoes are skipped.
- `heal` (every run) finishes anything that stopped halfway: grants epochs `GET /v1/keys` lists as missing, rotates when `rotationDue` (another phone's concurrent rotation, a 400, is fine). So `approveClaim` and `setRecoveryKey` are safe to retry.
- `rotateKeys` pulls everything first and signs `closedSeq` = this phone's `lastSeq`; on 409 it pulls and retries, up to three times. Removing phones = a signed `remove` each, then one rotation.
- Live socket: the server sends a `ping` every `LIVE_HEARTBEAT_MS`; once one has arrived, a socket quiet for 2.5× that is replaced (Android's WebSocket never notices a socket the server dropped).
- `background.ts` is imported first by `index.ts`: headless launches render no screen. Push uses the phone's own token (`getDevicePushTokenAsync`, FCM or APNs): no Expo push service, no EAS. FCM needs `apps/mobile/google-services.json` (gitignored). Without push (no registered token) and with other phones, medication reminders say to check the app first.
- Notification permission is asked when sync starts (setup, join, recovery): removal messages have no switch of their own. A removed phone is told once and Home shows `SyncStopped` until sync is turned off.
- **Restored server:** phones give back log entries it lost, only when its log is an exact prefix of theirs (`entriesToRestore`; an empty log, a deleted family, is never restored). After `admin.js restored` (`restored.gen`) or a seq that went back (`serverWentBack`), a phone resyncs everything (`resyncAfterRestore`) and keeps a floor (`settings.sync.floors`). Not automatic: a family whose phones all joined after the backup.
- **No moving servers in the app** (removed before launch, LAUNCH.md A18): a family moves by hand: turn sync off on every phone, set up on the new server ("Use your own server"), add the others with merge, make a new recovery key. Every move involves a self-hosted server, so someone in the family runs one; the steps belong on the website's self-hosting page, not in the app (decided 2026-11-28: no guide or hint there). `moved` records from apps that still had Move are skipped like any unknown kind; the server refuses them (400). Don't bring Move back without the gaps in LAUNCH.md S10.

## Payments in the app (`access.ts`, `store.ts`)
- Each run reads `GET /v1/entitlement` (404 from an older server = `free`) into `useAccessStore`.
- Buying: the test store whenever the server offers it, else Play/App Store through `expo-iap` (pinned to Play with `android.store` in app.json). Each purchase carries the device id (`obfuscatedAccountId`, `appAccountToken`). Google purchases are acknowledged/consumed by the server; StoreKit's are finished on the phone after the server took them.
- Each foreground run re-sends paid purchases that never reached the server. Never an acknowledged Android unlock: that would move it here.
- An unlock used by another active phone (`UnlockInUse`) is never moved silently: ask (move it, or buy a gift). After joining, `restoreQuietly` moves the store account's unlock only if no phone in use holds it, without `restorePurchases` (it can ask for the Apple ID password).
- Builds not from a store buy with test accounts only (license testers, sandbox); the server takes sandbox purchases only with `APPLE_ALLOW_SANDBOX=1`.

## Product decisions (don't undo without asking)
- No "delete the family" button: any phone can remove the others and leave; the last one leaving deletes the family. One phone shouldn't end sync for everyone in one tap.
- Setup and recovery use Subby Sync (`OFFICIAL_SERVER`) unless "Use your own server" is picked.
- Add a phone: no extra step before the QR code. A phone that joined after the trial is never told "your trial is over".
- After setting up alone: Add a phone first, then the recovery key (both skippable); a Home nudge after 3 days until there's a key or a second phone.
- `ShareNudge` shows once; never again after it's dismissed or sync is set up.
- The inactivity warning is a local notification rescheduled 11 months ahead after each run, so only a phone that stopped syncing sees it.
- `AccessDevTools` (dev builds, test-store servers, sandbox unlocks) is the app's only refund entry; real customers ask the store.
