# Store forms (LAUNCH.md R2, R3)

The answers to paste into Play Console (Policy → App content) and App Store Connect (App Privacy, App Review Information). Drafted 2026-12-21 from the privacy page (`subby.baby/privacy/`) and the code. Keep them in step with the privacy page: if one changes, check the other.

## What counts as "collected"

Both stores count only data that leaves the device in a form we (or a third party) can read.
- **Entries, children, photos, device names:** end-to-end encrypted, and only the family's devices have the keys. Play exempts data "unreadable by you or anyone other than the sender and recipient as a result of end-to-end encryption" ([Play's Data safety help](https://support.google.com/googleplay/android-developer/answer/10787469)). Apple counts data as collected only if "you and/or your third-party partners [can] access it" beyond serving the request. So neither store counts them. Signal's labels take the same position.
- **Backups:** go to the user's own Google or Apple account, never to us: not collected.
- **Left over, and only once sync is set up on `sync.subby.baby`:** random ids (family, device, entry), the push token, and, after a purchase, the store's purchase reference. Without sync the app sends nothing. A self-hosted server isn't ours.
- **No SDK collects anything else:** no analytics, crash reporting or ads (checked 2026-12-21 against `apps/mobile/package.json`). FCM (through `expo-notifications`) creates a Firebase installation id and the push token.

## Google Play

### Data safety
- Does your app collect or share any of the required user data types? **Yes**
- Is all of the user data collected by your app encrypted in transit? **Yes**
- Which account creation methods? **None** (no accounts; the app is usable without one)
- Data deletion: "Do you provide a way for users to request that their data is deleted?" **Yes.** URL: `https://subby.baby/privacy/#formal` (Your rights: turning sync off on the last device deletes the family from the server; or email privacy@subby.baby)

Data types (everything else: not collected):

| Type | Collected | Shared | Ephemeral | Required or optional | Purposes |
|---|---|---|---|---|---|
| Device or other IDs | Yes | No | No | Optional (only with sync) | App functionality |
| Financial info → Purchase history | Yes | No | No | Optional (only when buying Subby Family) | App functionality |

- **Not "shared":** Hetzner, FCM, APNs and the stores act for us (service providers), which Play doesn't count as sharing.
- **Not declared:** health info, photos, app activity, other user-generated content (all end-to-end encrypted); IP addresses (held in memory only while connected, never logged).

### Content rating (IARC questionnaire)
- Category: **Reference, News, or Educational**? No: **All Other App Types** (a utility, no games, no news).
- Violence, sexuality, language, controlled substances, crude humor, gambling, horror: **No** to all. Medication logging isn't a reference to drugs in the IARC sense (doses of the baby's own medicine, nothing recreational).
- Do users interact or exchange content? **Yes.** Family devices share entries, notes and photos with each other. Invite-only (a QR code or a code sent by hand), no public content, no chat with strangers. This adds "Users Interact"; the rating stays the lowest.
- Does the app share the user's location? **No**
- Does the app allow digital purchases? **Yes** (Subby Family)
- Expected result: PEGI 3 / Everyone, with "Users Interact, In-App Purchases".

### Target audience and content
- Target age groups: **18 and over** only.
- Could the app unintentionally appeal to children? **No.** The store listing and the app are written for parents; the cute submarine is the brand, but nothing is aimed at children (no games, no characters to play with).
- Not part of the Designed for Families program.

### Other declarations
- **Ads:** No ads.
- **App access:** All functionality is available without special access (no login). Sync after the 14-day trial needs the purchase; reviewers get the trial.
- **Health apps** (Policy → App content → Health apps): the app has health features. Tick what the live list offers closest to: **Sleep management**, **Nutrition and weight management** (feeds, solids, growth), **Medication** (medicine doses and reminders). Not a medical device, no diagnosis, not connected to Health Connect.
- **Financial features:** None. **Government app:** No. **News app:** No.
- **Category:** Parenting. Tags: baby tracker, breastfeeding, sleep tracking (pick from Play's list).
- **Contact details:** `support@subby.baby`, website `https://subby.baby`, privacy policy `https://subby.baby/privacy/`.

## App Store Connect

### App Privacy ("nutrition labels")
- Do you or your third-party partners collect data from this app? **Yes**

| Type | Purpose | Linked to the user? | Tracking? |
|---|---|---|---|
| Identifiers → Device ID | App Functionality | No | No |
| Purchases → Purchase History | App Functionality | No | No |

- **Not linked:** the server has no name, email, phone number or account, only random ids. The family id ties devices together but to no identity. Apple's "linked" means linked to the user's identity (account, device or contact details). This one is a judgment call: if you prefer the stricter reading (the purchase reference could be matched to an Apple ID by Apple), mark both as "Linked to you". That changes the label from "Data Not Linked to You" to "Data Linked to You" and nothing else.
- **No tracking:** nothing is combined with other companies' data or used for ads.
- The privacy policy URL: `https://subby.baby/privacy/`.

### Age rating
All "None"/"No", except "Unrestricted web access": No; "In-app purchases": Yes. Result: 4+. **Not** the Kids category.

### Category
Primary: **Health & Fitness**; secondary: **Lifestyle**. (No Parenting category on the App Store.)

### Availability (both stores)
All countries except:
- **China mainland** (App Store; Play doesn't run there), decided 2026-12-21: Apple lists an app there only with an ICP filing number, which needs a Chinese entity and host; China also regulates apps with encryption separately; Subby has no Chinese translation. Hong Kong, Macau and Taiwan are separate storefronts and stay in.
- **France, on both stores, until the ANSSI declaration is through** (decided 2026-12-21). France wants a declaration to ANSSI before software with encryption for confidentiality is supplied there; App Store Connect's export compliance asks for it as soon as France is in the storefronts. Play doesn't check, but the rule is the same, so France is left out there too. The French listing and screenshots stay in place. Follow-up: LAUNCH.md L6.

### Export compliance (`ITSAppUsesNonExemptEncryption`)
**Answered 2026-12-21 for build 1:** yes, standard encryption algorithms besides Apple's own; France not in the storefronts (above), so no documentation needed. Was the user's call. The app encrypts user data itself with standard, published algorithms (XChaCha20-Poly1305, Ed25519, X25519, ML-KEM, SHA-256, scrypt, SQLCipher; all from open-source libraries, nothing proprietary), on top of HTTPS. Once decided, set `ios.infoPlist.ITSAppUsesNonExemptEncryption` in `app.json` so App Store Connect stops asking on every build.

### App Review Information
- Sign-in required: **No** (there are no accounts).
- Contact: the user's name, phone and `support@subby.baby`.
- Notes:

```
Subby is a baby tracker (feeds, diapers, sleep, growth, medicine). It works fully on one device with no account: open it, add a child, and log from the Home tiles. Nothing leaves the device unless sync is set up.

Sync (optional) shares the log between a family's devices, end-to-end encrypted, through our server sync.subby.baby. It's free for 14 days, then a one-time in-app purchase per family ("Subby Family", sync_family). To try it:
1. On device A: Settings → Sync between devices → Set up sync. The Sync screen shows the trial and the Subby Family purchase.
2. On device A: Add a device → "Send the code instead", and copy the message.
3. On device B: on the first screen choose "Join a family" (or Settings → Sync between devices → Join with a code from that device), paste the code, and compare the 6-digit codes on both devices.
Entries logged on one device then appear on the other within seconds.

With a single device you can still see everything up to step 2, and buy Subby Family on the Sync screen; "Restore a purchase" is on the same screen.

Camera access is only used to scan the QR code of another family device. Notifications are for reminders the parent sets and for alerts from other family devices.

Subby gives no medical advice; sleep predictions and growth percentiles say so where they appear.
```

## What's new in 1.0.0 (Play release notes, max 500 characters)
Play only; the App Store shows no notes for a first version.

```
<en-US>
The first release of Subby. Track feeds, diapers, sleep and more, privately on your phone. Share the log with your family, end-to-end encrypted.
</en-US>
<de-DE>
Die erste Version von Subby. Stillen, Windeln, Schlaf und mehr festhalten, privat auf deinem Handy. Teile das Protokoll mit deiner Familie, Ende-zu-Ende-verschlüsselt.
</de-DE>
<es-ES>
La primera versión de Subby. Registra tomas, pañales, sueño y más, de forma privada en tu teléfono. Comparte el registro con tu familia, con cifrado de extremo a extremo.
</es-ES>
<es-419>
La primera versión de Subby. Registra tomas, pañales, sueño y más, de forma privada en tu teléfono. Comparte el registro con tu familia, con cifrado de extremo a extremo.
</es-419>
<fr-FR>
La première version de Subby. Suivez les tétées, les couches, le sommeil et plus encore, en privé sur votre téléphone. Partagez le journal avec votre famille, chiffré de bout en bout.
</fr-FR>
<nl-NL>
De eerste versie van Subby. Houd voedingen, luiers, slaap en meer bij, privé op je telefoon. Deel het logboek met je gezin, end-to-end versleuteld.
</nl-NL>
<it-IT>
La prima versione di Subby. Registra poppate, pannolini, sonno e altro, in privato sul tuo telefono. Condividi il diario con la tua famiglia, con crittografia end-to-end.
</it-IT>
<pt-BR>
A primeira versão do Subby. Registre mamadas, fraldas, sono e mais, com privacidade no seu celular. Compartilhe o registro com sua família, com criptografia de ponta a ponta.
</pt-BR>
```
