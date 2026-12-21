import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pickLocale, registerCatalog, setLocale, type Locale } from '@subby/shared/i18n';
import { TRANSLATIONS } from '@subby/shared/i18n/catalogs';
import { DATA_DIR, dropRoot, isApp, readConfig } from './config';
import { HomeAssistant } from './homeassistant';
import { pair } from './pair';
import { Store } from './store';
import { Sync } from './sync';
import { PairingPage } from './web';

/** The database holds the family's keys and data: readable by this user only. */
function openStore() {
  dropRoot();
  return new Store(join(DATA_DIR, 'bridge.db'));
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

/** Docker restarts the container. Home Assistant doesn't, and after a reboot its broker may still be starting. */
async function retry<T>(attempt: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await attempt();
    } catch (e) {
      if (!isApp) throw e;
      console.error(e instanceof Error ? e.message : e);
      await sleep(10_000);
    }
  }
}

/** What a stop does: as the container's first process, a signal without a handler would do nothing at all. */
let cleanup = () => Promise.resolve();
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  void cleanup().finally(() => process.exit(0));
}

async function runBridge() {
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const { mqtt, language } = await retry(readConfig);
  for (const [locale, catalog] of Object.entries(TRANSLATIONS)) registerCatalog(locale as Locale, catalog);
  setLocale(pickLocale([language]));

  const store = openStore();
  cleanup = async () => store.close();
  let sync: Sync | null = null;
  if (isApp) new PairingPage(store, () => sync?.status ?? 'ok').listen();
  if (!store.family) console.log(isApp ? 'Not paired yet. Open the web UI.' : 'Not paired yet. Run the `pair` command (see the README).');
  while (!store.family) {
    await sleep(2000);
    store.load();
  }

  let ha: HomeAssistant | null = null;
  const publish = () => ha?.publish(running.status);
  const running = (sync = new Sync(store, publish));
  const onChange = () => {
    publish();
    running.request();
  };
  ha = await retry(() => HomeAssistant.connect(mqtt, store, onChange));
  const connected = ha;
  cleanup = async () => {
    running.stop();
    await connected.close().finally(() => store.close());
  };
  // What's here already, without waiting for the sync server.
  publish();
  running.start();
  setInterval(publish, 60_000);
  console.log('Running.');
}

const command = process.argv[2];
(command === 'pair' ? runPair() : runBridge()).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
