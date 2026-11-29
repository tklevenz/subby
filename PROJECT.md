# Project Overview: Subby

> **Master Hand-off Document for AI Agents & Developers**
> *Project Name:* Subby
> *Core Vision:* A privacy-first, offline-first, exceptionally fast baby tracking mobile application combining the data-ownership ethos of Signal with the reliability and speed required by tired parents at 3 AM.

---

## 1. Project Premise & Problem Statement

Mainstream baby tracking applications (e.g., Huckleberry, Glow, Nara Baby) offer polished user experiences but engage in heavy data harvesting, profiling infant health, sleep, and feeding patterns for advertising or third-party data brokers.

Conversely, existing self-hosted open-source alternatives (like Baby Buddy) respect privacy but suffer from clunky, slow web interfaces that fail the "Wife/Partner Acceptance Factor" during middle-of-the-night care routines.

**Subby bridges this gap:**

* **Zero-Knowledge Privacy:** End-to-end encrypted (E2EE) synchronization where the server acts as an encrypted storage blob relay and cannot read user data.
* **Frictionless UI:** Designed specifically for one-handed, 3 AM operation with high-contrast dark modes, haptic feedback, and a 2-tap maximum logging rule.
* **Power-User Extensibility:** Future-proofed with an optional API and official Home Assistant integration tier for technical parents.

---

## 2. Architecture & Security Model (The "Signal" Approach)

Subby is built on a **Local-First, Offline-Capable Architecture**.

### Data Storage & Encryption

* **Local Database:** SQLite via `expo-sqlite`. In dev/production builds it is encrypted at rest with **SQLCipher** (the `useSQLCipher` plugin option), with the key in the device keychain (`expo-secure-store`). Expo Go builds are unencrypted and for development only.
* **Primary Keys:** All entity IDs (`id`, `childId`) are client-generated **UUIDv7** strings to ensure collision-free offline creation and chronological sorting.
* **Soft Deletes:** No hard database deletes. Records utilize an `isDeleted` boolean flag and an `updatedAt` timestamp to prevent sync corruption.

### Cryptographic Sync & Handshake (v1.0 Design)

1. **Client Key Pairs:** Each user generates an asymmetric key pair. Private keys never leave the device hardware enclave.
2. **Shared Symmetric Key (`SharedLogKey`):** A symmetric key encrypts all baby log payloads (diapers, feeds, sleep).
3. **Zero-Knowledge Relay:** The NestJS backend stores only encrypted metadata and encrypted key blobs. It never holds plaintext access to the health logs.
4. **Device Authorization (Layer 2):** New devices or secondary screens (e.g., an iPad in the nursery) are authorized securely via a local QR code handshake with an existing trusted device.

---

## 3. Monetization (decided 2026-11-29; replaces the per-phone model of 2026-11-05)

Subby is open source: the app and shared package are MIT, Subby Sync (the server) is AGPL-3.0, and the name is kept as a trademark. The app is free and complete on its own, for any number of children: a single parent can keep everything on the device, with the backup file for safety. We charge only for what costs money to run: the official Subby Sync server, for an encrypted backup off the device and for sharing between devices. Self-hosting is free.

**The model: a one-time unlock per family, no subscription.** Baby tracking lasts a few years, so the hosting cost per family is bounded and a one-time price can cover it. Parents also dislike subscriptions for a tool they'll stop using. The unlock belongs to the family, not to a device: whoever buys it, on either store, unlocks every device in the family, iPhone and Android alike.

| | App only | Official Subby Sync | Self-hosted Subby Sync |
| --- | --- | --- | --- |
| **App features, children** | All, unlimited | All, unlimited | All, unlimited |
| **Devices that sync** | — | Backup: 1 (€7.99); Family: up to 10 (€14.99); Backup → Family: €6.99. Once, 14-day trial | Unlimited, free |
| **Push notifications** | Not needed (reminders are local) | Yes | No at launch; a free relay through our server later |
| **Photo sync** | No | Up to 2 GB per family | Unlimited (your storage) |
| **Backup** | The backup file | The backup file, plus recovery from the server with the 24 words | The same, on your server |

**The products** (non-consumable, one-time, Apple Family Sharing off; the store names start with "Subby" so they aren't confused with Apple's Family Sharing):

| Product id | Store name | Price | Gives the family |
| --- | --- | --- | --- |
| `sync_backup` | Subby Backup | €7.99 | 1 device: an encrypted cloud backup with recovery, for a parent on their own |
| `sync_family` | Subby Family | €14.99 | Up to 10 devices |
| `sync_family_upgrade` | Upgrade to Family | €6.99 | Up to 10 devices; the app offers it only to a family that has Backup |

Backup and the upgrade add up to Family (€14.98), so starting small costs nothing extra, and two parents can split it: one buys Backup, the other upgrades when their device joins. Most families are two parents; grandparents, a nanny or a tablet come free within the 10.

**How it works:**
- **A family's limit** is the best of the purchases tied to it: Family or the upgrade → 10 devices, Backup → 1, none → 0 (after the trial). The upgrade counts as Family on its own, so a family keeps Family if the Backup bought alongside it moves elsewhere.
- **No joining over the limit:** a family at its limit can't add a device: Add a device is off until one is removed, or the family upgrades (Upgrade to Family on Backup). There's no "replace a device" flow (decided 2026-11-29). During the trial the limit is 10, and a family's first second device may always join (it starts the trial), so a partner joins during the trial and can upgrade from their own device later. **The one exception is recovery:** an `add` signed by the recovery key may take the family one over, since a Backup family that lost its only phone couldn't recover otherwise (the lost phone still counts, and the recovery key can only add). The recovered device removes the lost one and only reads until it has. To move a Backup family to a new phone, save the recovery words on the old one and recover on the new one, or upgrade.
- **Over the limit** happens only when the trial ends or a refund lowers the limit. Then the devices that joined first write; the others read everything, and what they log stays on the device, pending, until there's room (logging is never blocked).
- **Trial:** a family syncs fully (up to 10 devices) for 14 days from when its second device first joins (a device set up alone has 14 days from setup until then; the trial starts over once, when sharing starts). No card, nothing renews. When the trial ends, or a refund lowers the limit, devices over the limit still sync for 48 hours (so a partner's phone doesn't stop in the middle of the night), then read only.
- **Purchases** belong to the buyer's store account and are tied to one family at a time. They carry the buying device's id through the store's own account field (Apple `appAccountToken`, Google `obfuscatedAccountId`) so the server knows the family. The server verifies them itself against Google Play and the App Store (no RevenueCat) and stores only store, transaction id, kind and the family. No personal data, no expiry. Refunds revoke. Self-hosted mode always allows everything.
- **Restoring:** a device whose family is below Family checks its own store account quietly (and on "Restore purchases") and ties any purchase that isn't tied to a family to its own. One tied to another family moves only after a confirm ("this takes Subby Sync away from *that family*"), at most once every 30 days. So a new device in the same family needs no restore, a family that was deleted gets its unlock back when its parents set up again, and parents who separate each take what they bought.
- **Switching between Android and iPhone** doesn't matter while the family exists. Moving a purchase to a new family needs the store account that bought it.
- **Every device counts,** a phone, a tablet or a Home Assistant bridge alike: the server can't tell them apart in an open protocol. A bridge needs a place within the limit to join, which Family's 10 leave room for; one that joined during the trial and ended up over the limit still reads, so its sensors keep working.
- **Photos:** shrunk when picked (~2048 px). Past the 2 GB allowance, new photos stay on the device only, as oversized ones already do.
- **Inactive families:** deleted from the server after 12 months without any device syncing, with warnings in the app from month 11. The devices keep all their data, and the purchases come back with a restore (the server re-checks them with the store).
- **Hosting:** Hetzner, Germany (a Cloud VPS, Object Storage for photos, encrypted nightly backups).
- Not at launch: a tip or supporter purchase.

The launch tickets for all of this are in `LAUNCH.md`.

---

## 4. Tech Stack Specification

### Monorepo Infrastructure

* **Tooling:** `pnpm` workspaces + `Turborepo`.
* **Shared Contract:** `packages/shared` containing strict `zod` schemas and TypeScript interfaces shared between the mobile client and backend.

### Frontend (Mobile App)

* **Framework:** React Native via **Expo SDK 57** (Expo Router).
* **Styling:** **NativeWind v4** (Tailwind CSS for React Native), utilizing an OLED-friendly dark palette (roles from `theme/palette.js`, e.g. `bg-ground`).
* **State Management:** **Zustand** (synchronous in-memory store hydrating directly from local SQLite).
* **Local Database:** `drizzle-orm` over `expo-sqlite` (SQLCipher in native builds), with migrations from `drizzle-kit`.
* **Interactions:** `expo-haptics` for tactile feedback on logging actions.

### Backend & Infrastructure (v1.0 & Beyond)

* **Framework:** **NestJS** (TypeScript) with modular architecture.
* **Database:** **PostgreSQL** with Prisma or Drizzle ORM.
* **Hosting:** **Hetzner Cloud** (EU-based, strict GDPR compliance, optimal price-to-performance).

---

## 5. Development Roadmap & Status

* **Phase 1: Local-First Solo App (MVP v0.1) — *In Progress***
* Feature parity with Huckleberry + Baby Buddy, in sub-phases:
  * 1.1 Foundation (done 2026-10-19): schema v2 (11 log types, canonical units), migrations, multiple children, settings, tabs, edit/backdate, persistent timers.
  * 1.2 Tracking parity (done 2026-10-19): live breastfeeding L/R timer, bottle milk type, solids, pumping, growth, temperature, medication, potty, activities, milestones, notes/tags.
  * 1.3 Baby Buddy import (done 2026-10-19): in-app, over Baby Buddy's REST API (URL + token), re-runnable without duplicates via `import_ref`.
  * 1.4 History, trends, WHO growth percentiles, CSV export (done 2026-10-19).
  * 1.5 Local reminders (feeds, medication, nap window) + on-device nap prediction (SweetSpot equivalent; no cloud AI) (done 2026-10-20).
  * 1.6 Native build: SQLCipher (done 2026-10-22), widgets, Live Activities, Siri shortcuts (Watch + contraction timer are stretch goals).
* Monorepo setup, Zod schemas, encrypted SQLite/Drizzle integration, and Zustand store configured.
* 3 AM Dashboard UI: Status summary header, recent activity timeline, and thumb-zone quick action dock.


* **Phase 2: Encrypted Sync & Multi-User Handshake (MVP v1.0)**
* NestJS backend setup, cryptographic key exchange, user accounts, and real-time E2EE background sync.
* M1–M7 done (2026-10-23): crypto and protocol, server, sync engine, pairing, recovery key, photo sync, background sync and push.
* M8, open source and hosting readiness (all done):
  * Remove the app's premium gates: the one-child limit (`FREE_CHILD_LIMIT`, `PremiumGate`, the Baby Buddy import default) and the "Premium" label on CSV export.
  * Compress photos when they're picked: resize to a long edge of about 2048 px (avatars smaller) and re-encode as JPEG. There's no need to keep full-size camera photos (often 5–10 MB) in Subby; this keeps photo sync and the hosted allowance small. Existing photos stay as they are.
  * `LICENSE` files, the self-hosting README and the hosted-mode entitlements.
* Then: everything in `LAUNCH.md` (store billing for the family unlock (§3), the photo allowance, inactive-family cleanup, iOS, operations, legal, store release).


* **Phase 3: Integrations**
* Caregiver invites (limited or read-only), the push relay for self-hosted servers, and Home Assistant API webhooks. All free in the app; see §3.
