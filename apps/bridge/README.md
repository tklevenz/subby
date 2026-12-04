# Subby for Home Assistant

Shows your family's Subby log in Home Assistant, and logs from there: dashboards, automations, a button next to the changing table.

Subby's server can't read your data, so Home Assistant can't ask it. Instead this small bridge runs next to Home Assistant and joins your family as a device of its own, like another phone. It decrypts the log locally and passes it on over MQTT.

**What to know first:**
- Your baby's data is readable on your MQTT broker. Give the broker a password, and don't use a public one.
- The bridge's data folder holds your family's keys. Treat it like a phone.
- On the hosted Subby Sync the bridge counts as one of your family's devices. Over the limit it keeps reading, and what it logs waits until there's room. On your own server there's no limit.

## Setup

**With Home Assistant OS**, install it as an app from [subby-home-assistant](https://github.com/tklevenz/subby-home-assistant) instead: no files, no command line. The rest of this section is for Docker.

You need Docker, and Home Assistant with the [MQTT integration](https://www.home-assistant.io/integrations/mqtt/) (and a broker, such as the Mosquitto add-on).

1. In `apps/bridge`, create a file `.env`:

   ```sh
   MQTT_URL=mqtt://homeassistant.local:1883
   MQTT_USERNAME=subby
   MQTT_PASSWORD=…
   TZ=Europe/Amsterdam     # yours: it decides when "today" starts
   SUBBY_LANGUAGE=en       # entity names: en, de, es, fr, it, nl, pt-BR
   ```

2. Start it: `docker compose up -d --build`
3. Pair it: `docker compose exec subby-bridge node main.cjs pair`
   In Subby, open Sync → Add a device and share the code to yourself. Paste it, compare the 6 digits, and approve in the app. The code is valid for 10 minutes.

Each child appears as a device in Home Assistant.

## Entities

For each child (`emma` here):

| | Entities |
| --- | --- |
| Timers (switches) | `switch.emma_sleep`, `_breastfeeding_left`, `_breastfeeding_right`, `_tummy_time`, `_pumping` |
| Buttons | `button.emma_wet_diaper`, `_dirty_diaper`, `_wet_and_dirty_diaper`, `_undo` |
| Sleep | `sensor.emma_asleep_since`, `_awake_since`, `_next_sleep`, `_last_sleep` |
| Feeding | `sensor.emma_last_feeding`, `_next_side`, `_last_pumping` |
| Care and health | `sensor.emma_last_diaper`, `_last_tummy_time`, `_last_medication`, `_next_medication`, `_temperature`, `_weight`, `_height`, `_head_circumference`, `_last_note`, `_birthday` |
| Today | `sensor.emma_sleep_today`, `_naps_today`, `_feedings_today`, `_bottle_today`, `_diapers_today`, `_tummy_time_today` |

The `last_…` sensors carry the entry's details as attributes (`amount_ml`, `condition`, `notes`…). `sensor.subby_sync` says whether the bridge syncs.

Turning a breastfeeding switch on while the other side runs changes sides; turning the running side off ends the feed. Undo deletes what the bridge itself logged last, within the hour, and never an entry from a phone.

## Actions

For entries with details, copy [`homeassistant/subby.yaml`](homeassistant/subby.yaml) to your Home Assistant's `config/packages/` and turn packages on in `configuration.yaml`:

```yaml
homeassistant:
  packages: !include_dir_named packages
```

After a restart there are actions such as `script.subby_log_bottle`, `_diaper`, `_solids`, `_sleep`, `_tummy_time`, `_pumping`, `_medication`, `_temperature`, `_growth` and `_note`, with their fields in the automation editor:

```yaml
action: script.subby_log_bottle
data:
  amount_ml: 120
  milk_type: formula
```

They send JSON to the MQTT topic `subby/log`, which anything else (Node-RED, an ESPHome button) can do too:

```json
{ "child": "Emma", "type": "feed", "method": "bottle", "amount_ml": 120 }
```

`child` isn't needed with one child; `start` and `end` take a date with its time zone or epoch milliseconds. The bridge's log says why an entry was refused (`docker compose logs`).

## Removing it

Remove "Home Assistant" from the device list in Subby, then `docker compose down -v`, and delete the Subby devices in Home Assistant.
