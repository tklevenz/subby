import { createServer, type IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import { t } from '@subby/shared/i18n';
import { pair } from './pair';
import type { Store } from './store';
import type { Status } from './sync';

/** Home Assistant's proxy (ingress) has checked who is asking; nobody else may. */
const INGRESS = '172.30.32.2';
/** An invite is a few hundred characters. */
const MAX_BODY = 10_000;

/** The page in Home Assistant that pairs the bridge: paste the code from the app, compare the 6 digits. */
export class PairingPage {
  /** Going on: the digits to compare, once there are any. */
  private pairing: { code?: string } | null = null;
  private error = '';

  constructor(
    private readonly store: Store,
    private readonly status: () => Status,
  ) {}

  listen(port = 8099, allowed = INGRESS) {
    return createServer((req, res) => {
      void this.handle(req, allowed)
        .catch(() => ({ status: 400, html: '' }))
        .then(({ status, html }) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html));
    }).listen(port, '0.0.0.0');
  }

  private async handle(req: IncomingMessage, allowed: string) {
    if (req.socket.remoteAddress !== allowed) return { status: 403, html: '' };
    if (req.method === 'POST' && !this.pairing && !this.store.family) {
      const body = await text(req);
      if (body.length > MAX_BODY) return { status: 413, html: '' };
      this.start(new URLSearchParams(body).get('invite') ?? '');
    }
    return { status: 200, html: this.html() };
  }

  private start(invite: string) {
    const pairing: { code?: string } = {};
    this.pairing = pairing;
    this.error = '';
    pair(this.store, invite, (code) => (pairing.code = code))
      .catch((e: unknown) => {
        this.error = e instanceof Error ? e.message : String(e);
        console.error(`Pairing failed: ${this.error}`);
      })
      .finally(() => (this.pairing = null));
  }

  private html() {
    if (this.store.family) return page(`<p>${esc(t(this.status() === 'removed' ? 'ha.removed' : 'ha.paired'))}</p>`);
    if (this.pairing) {
      const { code } = this.pairing;
      const body = code
        ? `<h2>${esc(t('join.confirmThere'))}</h2><p class="code">${code.slice(0, 3)} ${code.slice(3)}</p><p>${esc(t('join.confirmText'))}</p>`
        : `<p>${esc(t('join.checking'))}</p>`;
      // Loads itself again (as a GET) until it's done.
      return page(body, '<meta http-equiv="refresh" content="2">');
    }
    return page(`<form method="post">
      <label for="invite">${esc(t('ha.pairHowTo', { send: t('add.send') }))}</label>
      <textarea id="invite" name="invite" rows="5" required autocomplete="off"></textarea>
      ${this.error ? `<p class="error" role="alert">${esc(t('join.failed'))}: ${esc(this.error)}</p>` : ''}
      <button>${esc(t('join.useCode'))}</button>
    </form>`);
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (body: string, head = '') => `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width">${head}
<title>Subby</title>
<style>
  body { margin: 0; padding: 2rem 1rem; background: #0e1b3d; color: #fff; font: 1rem/1.5 system-ui, sans-serif }
  main { max-width: 30rem; margin: auto }
  textarea, button { box-sizing: border-box; width: 100%; margin: 1rem 0 0; padding: .75rem; border: 0; border-radius: .75rem; font: inherit }
  button { background: #ffd23f; color: #0e1b3d; font-weight: 700; cursor: pointer }
  .code { font-size: 2.5rem; font-weight: 700; letter-spacing: .15em }
  .error { color: #ffb4a8 }
</style>
<main><h1>Subby</h1>${body}</main>`;
