import { t } from '@subby/shared/i18n';
import { fetch as expoFetch } from 'expo/fetch';
import { seal, sign, toBase64, type DeviceLogEntry, type IdentityKeys } from '@subby/shared/crypto';
import {
  MAX_BLOB_BYTES,
  authMessage,
  type ChallengeResponse,
  type KeysResponse,
  type PullResponse,
  type PushResponse,
  type SyncRecord,
  type VerifyResponse,
} from '@subby/shared/sync';

export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The server's JSON answer, for errors that carry more than a message (`PurchaseInUseResponse`, `FamilyFullResponse`). */
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Whether `e` is an HTTP error from the server, with one of `statuses` (any status when none are given; 0 is "unreachable"). */
export const isHttpError = (e: unknown, ...statuses: number[]): e is SyncHttpError =>
  e instanceof SyncHttpError && (statuses.length === 0 || statuses.includes(e.status));

/** A removed device can't log in any more (its sessions and membership are gone). */
export const isRemoved = (e: unknown) => isHttpError(e, 401) || (isHttpError(e, 404) && /unknown device/i.test(e.message));

/** Records per pull page. */
const PULL_PAGE = 500;

/**
 * How long a request may take. React Native's Android HTTP client has no timeouts at all, so a stalled connection
 * would hang a sync run until the app is killed (A19). Every request gets `baseMs` (connecting, the server's work, a
 * small answer) plus its size at `bytesPerMs` (16 KB/s, about 128 kbit/s: a very slow connection). Uploads stop
 * at `maxUploadMs`: the server gives up on a request after 5 minutes anyway. A photo download gets its size's time
 * once the server has said how big it is. Changed only by tests.
 */
export const TIMEOUTS = { baseMs: 60_000, bytesPerMs: 16, maxUploadMs: 5.5 * 60_000 };

const uploadTime = (bytes: number) => Math.min(TIMEOUTS.baseMs + bytes / TIMEOUTS.bytesPerMs, Math.max(TIMEOUTS.baseMs, TIMEOUTS.maxUploadMs));
const downloadTime = (bytes: number) => TIMEOUTS.baseMs + bytes / TIMEOUTS.bytesPerMs;

/** The session was cancelled (`SyncSession.abort`, turning sync off): not a failure to report or retry. */
export class SyncCancelled extends Error {
  constructor() {
    super('Sync was cancelled'); // i18n-ignore
  }
}

/** A request's time limit, which also gives up when `outer` (the session's) is aborted. */
class Deadline {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onOuter = () => this.controller.abort();

  constructor(
    ms: number,
    private readonly outer?: AbortSignal,
  ) {
    if (outer?.aborted) this.controller.abort();
    outer?.addEventListener('abort', this.onOuter);
    this.extend(ms);
  }

  get signal() {
    return this.controller.signal;
  }

  /** From now, `ms` more (a download, once its size is known). */
  extend(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.controller.abort(), ms);
  }

  done() {
    if (this.timer) clearTimeout(this.timer);
    this.outer?.removeEventListener('abort', this.onOuter);
  }

  /** What a request that failed to complete throws: cancelled with the session, else unreachable (also a timeout). */
  failure(server: string) {
    return this.outer?.aborted ? new SyncCancelled() : new SyncHttpError(0, t('sync.error.unreachable', { server }));
  }
}

/** The official Subby Sync server (hosted, paid after the trial). Any other address is a self-hosted one. */
export const OFFICIAL_SERVER = 'https://sync.subby.baby';
export const isOfficialServer = (server: string) => normalizeServerUrl(server) === OFFICIAL_SERVER;

/** How a server is named to people: "Subby Sync" for the official one, else its address without the scheme. */
export const serverLabel = (server: string) => (isOfficialServer(server) ? 'Subby Sync' : server.replace(/^https?:\/\//, ''));

/** A family key (or any key) sealed to a public box key, as the server stores it. */
export const sealTo = (boxKey: Uint8Array, key: Uint8Array) => toBase64(seal(boxKey, key));

/** Every family key by epoch, sealed to one recipient, in the shape `grant` takes. */
export const sealEpochs = (boxKey: Uint8Array, keys: Iterable<[number, Uint8Array]>) =>
  [...keys].map(([epoch, key]) => ({ epoch, sealed: sealTo(boxKey, key) }));

/** Normalizes what people type: no trailing slash, https:// assumed when no scheme is given. */
export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** One JSON request, within its time limit (`TIMEOUTS`); `signal` is the session's (`SyncSession.abort`). */
export async function call<T>(server: string, method: string, path: string, body?: unknown, token?: string, signal?: AbortSignal): Promise<T> {
  const sent = body !== undefined ? JSON.stringify(body) : undefined;
  const deadline = new Deadline(uploadTime(sent?.length ?? 0), signal);
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${server}${path}`, {
      method,
      headers: {
        ...(sent !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: sent,
      signal: deadline.signal,
    });
    text = await res.text();
  } catch {
    throw deadline.failure(server);
  } finally {
    deadline.done();
  }
  let json: { message?: string } = {};
  try {
    json = JSON.parse(text) as { message?: string };
  } catch {
    // Not JSON (a proxy's error page): the status says enough.
  }
  if (!res.ok) throw new SyncHttpError(res.status, json.message ?? t('sync.error.server', { status: String(res.status) }), json);
  return json as T;
}

/** A photo transfer's answer, or its status as a `SyncHttpError`. */
function checked<R extends { ok: boolean; status: number }>(res: R): R {
  if (!res.ok) throw new SyncHttpError(res.status, t('sync.error.server', { status: String(res.status) }));
  return res;
}

/** The address answers, but it isn't a Subby Sync server. */
export class NotSubbyError extends Error {}

/** Checks that a URL is a Subby Sync server this app can talk to. */
export async function checkServer(server: string) {
  const info = await call<{ service?: string; protocol?: number; mode?: string; push?: boolean; testPurchases?: boolean }>(server, 'GET', '/v1/info');
  if (info.service !== 'subby-sync') throw new NotSubbyError(t('sync.error.notSubby'));
  if (info.protocol !== 1) throw new Error(t('sync.error.newerApp'));
  return info;
}

export const createFamily = (server: string, body: { familyId: string; entry: DeviceLogEntry; sealedKey: string }) =>
  call<{ familyId: string }>(server, 'POST', '/v1/families', body);

/**
 * An authenticated session for one device (or, with `asRecovery`, for the recovery key, which may only
 * read the log and keys and enroll a phone). Logs in by signing a challenge, and logs in again once when
 * the token expired or was revoked.
 */
export class SyncSession {
  private token: string | null = null;
  /** Aborted by `abort`: every request in flight gives up, and later ones fail at once (`SyncCancelled`). */
  private readonly cancel = new AbortController();

  constructor(
    readonly server: string,
    readonly deviceId: string,
    private readonly identity: IdentityKeys,
    private readonly asRecovery = false,
  ) {}

  /** A login going on: everything that needs one meanwhile (the first run, live, background setup) shares it. */
  private loggingIn: Promise<VerifyResponse> | null = null;

  /** Logs in by signing a challenge; joins the login going on, if any. */
  login(): Promise<VerifyResponse> {
    this.loggingIn ??= this.signIn().finally(() => (this.loggingIn = null));
    return this.loggingIn;
  }

  private async signIn(): Promise<VerifyResponse> {
    const who = this.asRecovery ? { recoverySignKey: toBase64(this.identity.sign.publicKey) } : { deviceId: this.deviceId };
    const { challenge } = await call<ChallengeResponse>(this.server, 'POST', '/v1/auth/challenge', who, undefined, this.cancel.signal);
    const res = await call<VerifyResponse>(
      this.server,
      'POST',
      '/v1/auth/verify',
      { challenge, signature: toBase64(sign(this.identity, authMessage(challenge))) },
      undefined,
      this.cancel.signal,
    );
    this.token = res.token;
    return res;
  }

  /** A token newer than `refused` (logging in when there's none, or it's still the refused one). */
  private async tokenAfter(refused?: string): Promise<string> {
    if (!this.token || this.token === refused) await this.login();
    return this.token!;
  }

  /**
   * Sends with the current token (logging in first if there is none), and once more on a 401: with a new login, unless
   * another request already logged in again meanwhile (requests in flight together all get the 401 of one old token).
   */
  private async authed<R>(send: (token: string) => Promise<R>): Promise<R> {
    const token = await this.tokenAfter();
    try {
      return await send(token);
    } catch (e) {
      if (!isHttpError(e, 401)) throw e;
      return send(await this.tokenAfter(token));
    }
  }

  request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.authed((token) => call<T>(this.server, method, path, body, token, this.cancel.signal));
  }

  /** Cancels every request of this session, now and later (sync turned off). They throw `SyncCancelled`. */
  abort() {
    this.cancel.abort();
  }

  log = () => this.request<{ entries: DeviceLogEntry[] }>('GET', '/v1/families/me/log');
  /** Gives back log entries the server lost (restored from a backup), signed as they were. */
  restoreLog = (entries: DeviceLogEntry[]) => this.request<{ index: number }>('POST', '/v1/families/me/log/restore', { entries });
  /** Appends a signed entry to the family's device log. */
  appendLog = (entry: DeviceLogEntry) => this.request<{ index: number }>('POST', '/v1/families/me/log', { entry });
  keys = () => this.request<KeysResponse>('GET', '/v1/keys');
  /** Seals family keys to a member (or the recovery key). */
  grant = (recipient: string, keys: { epoch: number; sealed: string }[]) => this.request<unknown>('POST', '/v1/keys/grant', { recipient, keys });
  /** Starts a new epoch: the signed entry and the new key sealed to every member and the recovery key. */
  rotate = (entry: DeviceLogEntry, sealed: Record<string, string>) => this.request<unknown>('POST', '/v1/keys/rotate', { entry, sealed });
  /** Deletes the family and everything the server holds for it. */
  deleteFamily = () => this.request<unknown>('DELETE', '/v1/families/me');
  push = (records: SyncRecord[]) => this.request<PushResponse>('POST', '/v1/sync/push', { records });
  pull = (since: number) => this.request<PullResponse>('GET', `/v1/sync/pull?since=${since}&limit=${PULL_PAGE}`);

  /** Uploads an encrypted file. Uses expo/fetch, which sends and receives raw bytes natively. */
  putBlob = (id: string, data: Uint8Array) =>
    this.raw(data.length, async (token, deadline) => {
      checked(
        await expoFetch(`${this.server}/v1/blobs/${id}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${token}` },
          body: data as Uint8Array<ArrayBuffer>,
          signal: deadline.signal,
        }),
      );
    });

  /** Downloads an encrypted file; null when the server no longer has it (its record moved on). */
  getBlob = async (id: string): Promise<Uint8Array | null> => {
    try {
      return await this.raw(0, async (token, deadline) => {
        const res = checked(await expoFetch(`${this.server}/v1/blobs/${id}`, { headers: { authorization: `Bearer ${token}` }, signal: deadline.signal }));
        // No photo is larger than the server takes, so a bigger answer isn't one (and would be read into memory whole).
        // Skipped like one that doesn't decrypt, so one bad answer can't stop sync.
        const length = Number(res.headers.get('content-length') ?? 0); // i18n-ignore
        if (length > MAX_BLOB_BYTES + 1) { // i18n-ignore
          console.warn(`[sync] photo ${id} is larger than any photo can be`); // i18n-ignore
          return null;
        }
        // The body's time, by its size (the largest photo's, when the server didn't say).
        deadline.extend(downloadTime(length || MAX_BLOB_BYTES));
        const data = new Uint8Array(await res.arrayBuffer());
        return data.length > MAX_BLOB_BYTES + 1 ? null : data;
      });
    } catch (e) {
      if (isHttpError(e, 404)) return null;
      throw e;
    }
  };

  /** A photo transfer within its time limit (`upload`: the bytes it sends). */
  private raw<R>(upload: number, send: (token: string, deadline: Deadline) => Promise<R>): Promise<R> {
    return this.authed(async (token) => {
      const deadline = new Deadline(uploadTime(upload), this.cancel.signal);
      try {
        return await send(token, deadline);
      } catch (e) {
        if (e instanceof SyncHttpError) throw e;
        throw deadline.failure(this.server);
      } finally {
        deadline.done();
      }
    });
  }

  /**
   * The WebSocket URL for live notifications, and the token to open it with (logging in first if there is none).
   * `refused`: a token the server just refused there (expired or revoked): log in again, unless that already happened.
   */
  async live(refused?: string) {
    return { url: `${this.server.replace(/^http/i, 'ws')}/v1/live`, token: await this.tokenAfter(refused) };
  }
}
