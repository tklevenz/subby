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
- Notes (also the reply to App Review's "Guideline 2.1 – Information Needed" of 2026-12-22, which asked for points 2–7 below in the reply *and* in this field, plus a screen recording on a physical device):

```
SCREEN RECORDING
Attached to our reply of 22 Dec 2026: an iPhone SE with the latest iOS, from launch through logging, history, trends, sync setup, the trial, buying Subby Family and "Restore a purchase".

1. ACCOUNTS AND USER CONTENT
There are no accounts: no registration, login or password, so there is nothing to delete. Without sync, nothing leaves the device. With sync, turning sync off on a family's last device deletes the family's data from our server.
Content is private to one family: entries, notes and photos are shared only between the family's own devices, which join by an invitation code shown on another family device and confirmed with matching 6-digit codes on both. Everything is end-to-end encrypted. There is no public content and no contact with other users, so there is nothing to report or block.

2. PURPOSE AND AUDIENCE
Subby is for parents and caregivers of babies and young children. It answers when the baby last ate, slept and had a diaper change, and what comes next. Logging takes one or two taps (one tap starts a nap). It also logs pumping, solids, growth, medicine, temperature and notes, shows the day's history, trends, WHO growth percentiles and a sleep schedule, and sets reminders. Parents who share the care can see the same log on each of their devices.

3. HOW TO USE IT
No login or sample files are needed.
- Open the app, enter a baby's name and birth date, tap Continue. Home shows tiles: tap Sleep to start a nap (tap again to end it), Feed for a feed sheet, Diaper and pick a type. History, Trends and Settings are the tabs at the bottom.
- Sync (optional), with two devices: on device A, Settings → Sync between devices → Set up sync. Then Add a device → "Send the code instead" and copy the message. On device B, choose "Join a family" on the first screen (or Settings → Sync between devices → Join with a code from that device), paste the code, and confirm that both devices show the same 6-digit code. Entries logged on one device then appear on the other within seconds.
- With one device, the Sync screen still shows the trial, the Subby Family purchase and "Restore a purchase".
- Camera access is only used to scan the QR code of another family device. Notifications are for reminders the parent sets and for alerts from other family devices.

4. EXTERNAL SERVICES
- Our own sync server, sync.subby.baby (hosted by Hetzner in Germany): relays the family's end-to-end encrypted data between its devices. It cannot read the data.
- Apple Push Notification service: tells a family's other devices that there is something new.
- In-App Purchase (StoreKit); our server verifies purchases with Apple's signed transactions and App Store Server Notifications.
- Optional, chosen by the user: importing from their own Baby Buddy server (open source, self-hosted).
No analytics, advertising, tracking, login provider or AI service.

5. REGIONS
The app works the same in every region. It is available in English, German, Spanish, French, Dutch, Italian and Portuguese (Brazil), following the device language, with metric or imperial units and 12- or 24-hour time from the device settings. It is not offered in France for now (pending the French encryption declaration) or in China mainland.

6. REGULATION AND THIRD-PARTY MATERIAL
Subby is a personal log for parents, not a medical device: it gives no diagnosis or treatment advice and says so where sleep predictions and growth percentiles appear. The growth percentiles use the WHO Child Growth Standards, which are published openly by the World Health Organization. No protected third-party material is included.

7. IN-APP PURCHASE
One product: "Subby Family" (sync_family), a non-consumable, one-time purchase per family. Everything on one device is free and complete, for any number of children. Sync between devices is free for 14 days; after that, Subby Family keeps up to 10 of the family's devices syncing. No subscription.
```

## What's new in 1.0.2 on the App Store (iOS skips 1.0.1)
App Store Connect → the version → What's New, per language. 1.0.2 plus 1.0.1's sync fix (its other two fixes were for Android).

```
en-US
Better sleep predictions. Bedtime now follows how the day's naps went: earlier after short naps, later after long or late ones. From 18 months, the first nap after a rough night comes earlier too. More reliable sync between your family's devices.

de-DE
Bessere Schlafvorhersagen. Die Schlafenszeit richtet sich jetzt nach den Nickerchen des Tages: früher nach kurzen, später nach langen oder späten. Ab 18 Monaten kommt nach einer unruhigen Nacht auch das erste Nickerchen früher. Zuverlässigerer Abgleich zwischen den Geräten deiner Familie.

es-ES
Mejores predicciones del sueño. La hora de dormir sigue ahora a las siestas del día: antes tras siestas cortas, más tarde tras siestas largas o tardías. A partir de los 18 meses, la primera siesta tras una mala noche también llega antes. Sincronización más fiable entre los dispositivos de tu familia.

es-419
Mejores predicciones del sueño. La hora de dormir ahora sigue a las siestas del día: más temprano después de siestas cortas, más tarde después de siestas largas o tardías. A partir de los 18 meses, la primera siesta después de una mala noche también llega antes. Sincronización más confiable entre los dispositivos de tu familia.

fr-FR
Des prévisions de sommeil plus justes. L'heure du coucher suit désormais les siestes de la journée : plus tôt après des siestes courtes, plus tard après des siestes longues ou tardives. Dès 18 mois, la première sieste après une nuit agitée arrive aussi plus tôt. Synchronisation plus fiable entre les appareils de votre famille.

nl-NL
Betere slaapvoorspellingen. De bedtijd volgt nu de dutjes van de dag: eerder na korte dutjes, later na lange of late. Vanaf 18 maanden komt na een onrustige nacht ook het eerste dutje eerder. Betrouwbaardere synchronisatie tussen de apparaten van je gezin.

it-IT
Previsioni del sonno migliori. L'ora della nanna ora segue i pisolini della giornata: prima dopo pisolini brevi, più tardi dopo quelli lunghi o tardivi. Dai 18 mesi, dopo una notte agitata anche il primo pisolino arriva prima. Sincronizzazione più affidabile tra i dispositivi della tua famiglia.

pt-BR
Previsões de sono melhores. A hora de dormir agora acompanha as sonecas do dia: mais cedo depois de sonecas curtas, mais tarde depois de sonecas longas ou tardias. A partir dos 18 meses, depois de uma noite agitada a primeira soneca também vem mais cedo. Sincronização mais confiável entre os dispositivos da sua família.
```

## What's new in 1.0.2 (Play release notes, max 500 characters)

```
<en-US>
Better sleep predictions. Bedtime now follows how the day's naps went: earlier after short naps, later after long or late ones. From 18 months, the first nap after a rough night comes earlier too.
</en-US>
<de-DE>
Bessere Schlafvorhersagen. Die Schlafenszeit richtet sich jetzt nach den Nickerchen des Tages: früher nach kurzen, später nach langen oder späten. Ab 18 Monaten kommt nach einer unruhigen Nacht auch das erste Nickerchen früher.
</de-DE>
<es-ES>
Mejores predicciones del sueño. La hora de dormir sigue ahora a las siestas del día: antes tras siestas cortas, más tarde tras siestas largas o tardías. A partir de los 18 meses, la primera siesta tras una mala noche también llega antes.
</es-ES>
<es-419>
Mejores predicciones del sueño. La hora de dormir ahora sigue a las siestas del día: más temprano después de siestas cortas, más tarde después de siestas largas o tardías. A partir de los 18 meses, la primera siesta después de una mala noche también llega antes.
</es-419>
<fr-FR>
Des prévisions de sommeil plus justes. L'heure du coucher suit désormais les siestes de la journée : plus tôt après des siestes courtes, plus tard après des siestes longues ou tardives. Dès 18 mois, la première sieste après une nuit agitée arrive aussi plus tôt.
</fr-FR>
<nl-NL>
Betere slaapvoorspellingen. De bedtijd volgt nu de dutjes van de dag: eerder na korte dutjes, later na lange of late. Vanaf 18 maanden komt na een onrustige nacht ook het eerste dutje eerder.
</nl-NL>
<it-IT>
Previsioni del sonno migliori. L'ora della nanna ora segue i pisolini della giornata: prima dopo pisolini brevi, più tardi dopo quelli lunghi o tardivi. Dai 18 mesi, dopo una notte agitata anche il primo pisolino arriva prima.
</it-IT>
<pt-BR>
Previsões de sono melhores. A hora de dormir agora acompanha as sonecas do dia: mais cedo depois de sonecas curtas, mais tarde depois de sonecas longas ou tardias. A partir dos 18 meses, depois de uma noite agitada a primeira soneca também vem mais cedo.
</pt-BR>
```

## What's new in 1.0.1 (Play release notes, max 500 characters)

```
<en-US>
More reliable sync between your family's devices. Links into Subby now always open the right screen, and restoring a backup shows the file's real name.
</en-US>
<de-DE>
Zuverlässigerer Abgleich zwischen den Geräten deiner Familie. Links zu Subby öffnen jetzt immer die richtige Seite, und beim Wiederherstellen eines Backups steht der richtige Dateiname da.
</de-DE>
<es-ES>
Sincronización más fiable entre los dispositivos de tu familia. Los enlaces a Subby abren siempre la pantalla correcta y, al restaurar una copia de seguridad, se ve el nombre real del archivo.
</es-ES>
<es-419>
Sincronización más confiable entre los dispositivos de tu familia. Los enlaces a Subby abren siempre la pantalla correcta y, al restaurar una copia de seguridad, se ve el nombre real del archivo.
</es-419>
<fr-FR>
Synchronisation plus fiable entre les appareils de votre famille. Les liens vers Subby ouvrent toujours le bon écran, et la restauration d'une sauvegarde affiche le vrai nom du fichier.
</fr-FR>
<nl-NL>
Betrouwbaardere synchronisatie tussen de apparaten van je gezin. Links naar Subby openen nu altijd het juiste scherm, en bij het terugzetten van een back-up zie je de echte bestandsnaam.
</nl-NL>
<it-IT>
Sincronizzazione più affidabile tra i dispositivi della tua famiglia. I link a Subby aprono sempre la schermata giusta e, quando ripristini un backup, vedi il vero nome del file.
</it-IT>
<pt-BR>
Sincronização mais confiável entre os dispositivos da sua família. Os links para o Subby abrem sempre a tela certa e, ao restaurar um backup, aparece o nome real do arquivo.
</pt-BR>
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
