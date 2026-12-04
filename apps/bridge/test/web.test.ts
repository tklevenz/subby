import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { t } from '@subby/shared/i18n';
import { brokerOf } from '../src/config';
import { Store } from '../src/store';
import { PairingPage } from '../src/web';

let server: ReturnType<PairingPage['listen']>;
afterEach(() => server.close());

const open = async (allowed?: string) => {
  server = new PairingPage(new Store(':memory:'), () => 'ok').listen(0, allowed);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

describe('the pairing page', () => {
  it('answers only Home Assistant', async () => {
    const url = await open();
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(url, { method: 'POST', body: new URLSearchParams({ invite: 'x' }) })).status).toBe(403);
  });

  it('says what is wrong with a code, and takes another', async () => {
    const url = await open('127.0.0.1');
    await fetch(url, { method: 'POST', body: new URLSearchParams({ invite: 'not a code' }) });
    const html = await (await fetch(url)).text();
    expect(html).toContain(t('invite.error.notCode'));
    expect(html).toContain('<form');
  });
});

it("builds the address of Home Assistant's broker", () => {
  expect(brokerOf({ host: 'core-mosquitto', port: 1883, ssl: false, username: 'addons', password: 'p' })).toEqual({ url: 'mqtt://core-mosquitto:1883', username: 'addons', password: 'p' });
  expect(brokerOf({ host: 'b', port: 8883, ssl: true }).url).toBe('mqtts://b:8883');
});
