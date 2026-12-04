# Home Assistant bridge (`apps/bridge`, `@subby/bridge`, MIT)

A Node process that is a device of the family (LAUNCH.md X3): it pairs like a phone, decrypts locally, and talks to Home Assistant over MQTT device discovery. User docs: its `README.md`. No native Python integration: that would mean a second implementation of the crypto.

- `sync.ts` follows the trust rules in `sync.md` (device log, epochs, restore floors, `settlePush`); a change to those rules in the app's engine belongs here too. It differs on purpose: **it never changes the family** (signs nothing into the device log, grants no keys, starts no epochs; the phones heal), has no photos, and after a server restore gives back only rows it wrote itself.
- `store.ts`: everything in memory, written through to SQLite (`node:sqlite`). Rows keep the device that wrote them, so `compareVersions` decides directly.
- `entities.ts`: one table (`ENTITIES`) drives discovery and state. **Frozen once released:** its keys (entity ids, unique ids, topics), the `subby/…` topics, and the log action's field names (the payload schema's, in snake_case). Names are `t('ha.…')`; entity ids stay English.
- `commands.ts`: what Home Assistant may do. The app's rules apply (no overlapping sleeps, `endedAt`, complete payloads). Retained commands are ignored and commands are QoS 0, so nothing is logged twice. Unknown fields are refused, not dropped.
- `homeassistant/subby.yaml`: the scripts that give actions with fields; they only build JSON for `subby/log`.
- Device classes: Home Assistant logs a warning for a wrong pair of device class, unit and state class. After changing `ENTITIES`, check with a real one (`ghcr.io/home-assistant/home-assistant` and `eclipse-mosquitto` in Docker).
- `test/sync.test.ts` runs against the real server (needs the dev Postgres; skipped without).
- Wire-format bodies (`ChildBody`, `LogBody`, `validBody`) are in `packages/shared/src/sync/bodies.ts`, shared with the app and kept off the sync index, which the server imports.
