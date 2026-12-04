import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pickLocale, registerCatalog, setLocale, type Locale } from '@subby/shared/i18n';
import { TRANSLATIONS } from '@subby/shared/i18n/catalogs';
import { HomeAssistant } from './homeassistant';
import { pair } from './pair';
import { Store } from './store';
import { Sync } from './sync';

const env = process.env;

/** The database holds the family's keys and data: readable by this user only. */
function openStore() {
  process.umask(0o077);
  const dir = env.DATA_DIR ?? '/data';
  mkdirSync(dir, { recursive: true });
  return new Store(join(dir, 'bridge.db'));
}

async function runPair() {
  const store = openStore();
  if (store.family) throw new Error('Already paired. To pair again, remove this device in the app, stop the bridge and delete its data');
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const invite = await input.question('In Subby: Sync → Add a device → share the code, and paste it here:\n');
  input.close();
  await pair(store, invite, (code) => console.log(`\nCompare this code with the app's, then approve there:\n\n    ${code}\n`));
  console.log('Paired. The children appear in Home Assistant in a moment.');
  store.close();
}

async function runBridge() {
  if (!env.MQTT_URL) throw new Error('MQTT_URL is missing (for example mqtt://homeassistant.local:1883)');
  for (const [locale, catalog] of Object.entries(TRANSLATIONS)) registerCatalog(locale as Locale, catalog);
  setLocale(pickLocale([env.SUBBY_LANGUAGE ?? 'en']));

  const store = openStore();
  if (!store.family) console.log('Not paired yet. Run the `pair` command (see the README).');
  while (!store.family) {
    await sleep(2000);
    store.load();
  }

  let ha: HomeAssistant | null = null;
  const publish = () => ha?.publish(sync.status);
  const sync = new Sync(store, publish);
  ha = await HomeAssistant.connect({ url: env.MQTT_URL, username: env.MQTT_USERNAME, password: env.MQTT_PASSWORD, discoveryPrefix: env.DISCOVERY_PREFIX ?? 'homeassistant' }, store, () => {
    publish();
    sync.request();
  });
  sync.start();
  setInterval(publish, 60_000);
  console.log('Running.');

  const stop = () => {
    sync.stop();
    void ha.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

const command = process.argv[2];
(command === 'pair' ? runPair() : runBridge()).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
