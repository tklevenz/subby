# Store listings (LAUNCH.md R2, R3)

One file per store language: `en.md` (English, US; also used for en-GB unless it has its own), `de.md`, `es.md`, `fr.md`, `nl.md`, `it.md`, `pt-BR.md`. Each language is written for parents searching in that language, not translated word for word from English. Paste the fields into Play Console (Grow → Store presence → Main store listing, per language) and App Store Connect (the app's version page, per localization).

`node docs/store/check.mjs` checks every file: lengths, and the App Store keyword rules below.

## Fields

| Field | Store | Limit | Searched |
|---|---|---|---|
| Title | Play | 30 | yes |
| Short description | Play | 80 | yes |
| Name | App Store | 30 | yes |
| Subtitle | App Store | 30 | yes |
| Keywords | App Store | 100 | yes (hidden) |
| Promotional text | App Store | 170 | no (can change without a review) |
| Description | both | 4000 | Play yes, App Store no |

## Rules
- **The title (Play) and name (App Store) are "Subby: Private Baby Tracker" in every language** (decided 2026-12-17: one name everywhere, matching the trader declaration). So the other searched fields carry each language's search words.
- **The description is shared by both stores**, so it names no platform: Apple rejects metadata that mentions Android (guideline 2.3.10). It says "phones and tablets" and "every device in the family".
- **No prices** in any field: they differ by country and change. "A one-time purchase per family", "free for 14 days".
- **The medical disclaimer** (L4) closes every description.
- **App Store keywords:** comma-separated without spaces, no word that's already in the name or subtitle (they're indexed anyway), no plurals of those, no competitors' names, no other apps' trademarks.
- **Play:** no keyword lists, no "best"/"#1"/"free" claims in the title, no emoji or all-caps in the title. The full description is searched: the main words go in the short description and the first lines.
- **Claims must be true of the app:** no ads, no analytics or tracking (the app has neither), no account. Check before adding a feature line.
- Same name, developer and support details as the trader declaration (L3): `support@subby.baby`, `https://subby.baby`, privacy policy `https://subby.baby/privacy/`.
