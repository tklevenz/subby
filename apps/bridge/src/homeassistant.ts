import { connectAsync, type MqttClient } from 'mqtt';
import { Commands } from './commands';
import { LOG_TOPIC, STATUS_TOPIC, bridgeDiscovery, childDiscovery, childState, commandTopic, discoveryTopic, stateTopic } from './entities';
import type { Store } from './store';
import type { Status } from './sync';

export type MqttOptions = { url: string; username?: string; password?: string; discoveryPrefix: string };

/** Publishes the family's children to Home Assistant over MQTT, and takes its commands. */
export class HomeAssistant {
  private readonly commands: Commands;
  /** What was last published, by topic: only changes go out. */
  private readonly published = new Map<string, string>();

  private constructor(
    private readonly client: MqttClient,
    private readonly store: Store,
    private readonly prefix: string,
    /** Publish and sync: something was logged, or the broker is back. */
    private readonly onChange: () => void,
  ) {
    this.commands = new Commands(store);
  }

  static async connect({ url, username, password, discoveryPrefix }: MqttOptions, store: Store, onChange: () => void) {
    const will = { topic: STATUS_TOPIC, payload: Buffer.from('offline'), retain: true, qos: 1 as const };
    const client = await connectAsync(url, { username, password, will }).catch((e: Error) => {
      throw new Error(`Can't connect to the MQTT broker: ${e.message}`);
    });
    const ha = new HomeAssistant(client, store, discoveryPrefix, onChange);
    client.on('error', (e) => console.error(`MQTT: ${e.message}`));
    client.on('message', (topic, payload, packet) => ha.receive(topic, payload.toString(), packet.retain));
    // Reconnected: the broker has published `offline`, and may have restarted without its messages.
    client.on('connect', () => {
      ha.published.clear();
      ha.onChange();
    });
    // At most once (QoS 0): a command delivered twice would log twice.
    try {
      await client.subscribeAsync([LOG_TOPIC, commandTopic('+', '+')], { qos: 0 });
    } catch (e) {
      await client.endAsync(true); // or every retry leaves a connection open
      throw e;
    }
    return ha;
  }

  private receive(topic: string, payload: string, retained: boolean) {
    // A retained command would run again on every connect.
    if (retained) return;
    try {
      if (topic === LOG_TOPIC) this.commands.log(payload);
      else {
        const [, childId, key] = topic.split('/');
        this.commands.run(childId, key, payload);
      }
      this.onChange();
    } catch (e) {
      console.error(`Refused ${topic}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Publishes whatever changed. Called after every change, and every minute (naps come due, days end). */
  publish(status: Status, now = Date.now()) {
    if (!this.client.connected) return;
    this.send(discoveryTopic(this.prefix, 'bridge'), bridgeDiscovery());
    for (const child of this.store.children()) {
      this.send(discoveryTopic(this.prefix, child.id), childDiscovery(child));
      this.send(stateTopic(child.id), childState(child, this.store.logs(child.id), now));
    }
    // An empty message takes the device out of Home Assistant.
    for (const id of this.store.deletedChildren()) {
      this.send(discoveryTopic(this.prefix, id), '');
      this.send(stateTopic(id), '');
    }
    this.send(STATUS_TOPIC, status);
  }

  private send(topic: string, message: object | string) {
    const payload = typeof message === 'string' ? message : JSON.stringify(message);
    if (this.published.get(topic) === payload) return;
    this.published.set(topic, payload);
    this.client.publish(topic, payload, { retain: true, qos: 1 }, (e) => {
      if (e) this.published.delete(topic);
    });
  }

  async close() {
    // Without a connection it would wait for one, and the broker has said so itself.
    if (this.client.connected) await this.client.publishAsync(STATUS_TOPIC, 'offline', { retain: true, qos: 1 });
    await this.client.endAsync(true);
  }
}
