import { chownSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import type { MqttOptions } from './homeassistant';

const env = process.env;
export const DATA_DIR = env.DATA_DIR ?? '/data';

/** Set when this runs as a Home Assistant app (add-on): the socket of its Supervisor, for root only. */
const SUPERVISOR = env.SUPERVISOR_SOCKET;
export const isApp = !!SUPERVISOR;

export type Config = { mqtt: MqttOptions; language: string };
/** The app's options (`subby/config.yaml` in the subby-home-assistant repository). */
type Options = { language?: string; mqtt_url?: string; mqtt_username?: string; mqtt_password?: string };
type MqttService = { host: string; port: number; ssl?: boolean; username?: string; password?: string };

/** From the environment, or as a Home Assistant app from its options and Home Assistant's own broker. */
export async function readConfig(): Promise<Config> {
  const discoveryPrefix = env.DISCOVERY_PREFIX ?? 'homeassistant';
  if (!SUPERVISOR) {
    if (!env.MQTT_URL) throw new Error('MQTT_URL is missing (for example mqtt://homeassistant.local:1883)');
    return { mqtt: { url: env.MQTT_URL, username: env.MQTT_USERNAME || undefined, password: env.MQTT_PASSWORD || undefined, discoveryPrefix }, language: env.SUBBY_LANGUAGE ?? 'en' };
  }
  const options = JSON.parse(readFileSync(join(DATA_DIR, 'options.json'), 'utf8')) as Options;
  const mqtt = options.mqtt_url
    ? { url: options.mqtt_url, username: options.mqtt_username || undefined, password: options.mqtt_password || undefined }
    : brokerOf(await mqttService(SUPERVISOR));
  return { mqtt: { ...mqtt, discoveryPrefix }, language: options.language ?? 'en' };
}

export const brokerOf = ({ host, port, ssl, username, password }: MqttService) => ({ url: `${ssl ? 'mqtts' : 'mqtt'}://${host}:${port}`, username, password });

/** The broker Home Assistant knows about (the Mosquitto app). `fetch` can't use a socket. */
function mqttService(socketPath: string): Promise<MqttService> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/services/mqtt', timeout: 10_000 }, (res) => {
      text(res)
        .then((body) => {
          if (res.statusCode !== 200) throw new Error('Home Assistant has no MQTT broker. Install the Mosquitto broker app, or set mqtt_url in the configuration');
          return (JSON.parse(body) as { data: MqttService }).data;
        })
        .then(resolve, reject);
    });
    req.on('timeout', () => req.destroy(new Error("Home Assistant's Supervisor didn't answer")));
    req.on('error', reject).end();
  });
}

/**
 * Creates the data folder, and goes on as the image's `node` user when started as root: the Supervisor's socket and
 * the options are for root only, and Home Assistant owns the folder. Everything after this needs neither.
 */
export function dropRoot() {
  process.umask(0o077);
  mkdirSync(DATA_DIR, { recursive: true });
  if (process.getuid?.() !== 0 || !existsSync('/home/node')) return;
  const { uid, gid } = statSync('/home/node');
  chownSync(DATA_DIR, uid, gid);
  for (const file of readdirSync(DATA_DIR)) if (file.startsWith('bridge.db')) chownSync(join(DATA_DIR, file), uid, gid);
  process.setgroups!([gid]);
  process.setgid!(gid);
  process.setuid!(uid);
}
