import { sign, toBase64, type DeviceLogEntry, type IdentityKeys } from '@subby/shared/crypto';
import { authMessage, type ChallengeResponse, type KeysResponse, type PullResponse, type PushResponse, type SyncRecord, type VerifyResponse } from '@subby/shared/sync';

/** An HTTP error from the sync server; status 0 when it can't be reached. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function call<T>(server: string, method: string, path: string, body?: unknown, token?: string): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${server}${path}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    text = await res.text();
  } catch (e) {
    // `fetch failed` alone doesn't say whether it was the name, the certificate or a timeout.
    const cause = e instanceof Error ? ((e.cause as Error | undefined)?.message ?? e.message) : String(e);
    throw new HttpError(0, `Can't reach ${server}: ${cause}`);
  }
  let json: { message?: string } = {};
  try {
    if (text) json = JSON.parse(text) as { message?: string };
  } catch {
    // Not JSON: a proxy's error page (the status says enough), or a captive portal's that says 200.
    if (res.ok) throw new HttpError(0, `${server} didn't answer like a Subby Sync server`);
  }
  if (!res.ok) throw new HttpError(res.status, json.message ?? res.statusText);
  return json as T;
}

/** An authenticated session: logs in by signing a challenge, and once more when the token is no longer taken. */
export class Session {
  private token: string | null = null;

  constructor(
    private readonly server: string,
    private readonly deviceId: string,
    private readonly identity: IdentityKeys,
  ) {}

  async login(): Promise<VerifyResponse> {
    const { challenge } = await call<ChallengeResponse>(this.server, 'POST', '/v1/auth/challenge', { deviceId: this.deviceId });
    const signature = toBase64(sign(this.identity, authMessage(challenge)));
    const res = await call<VerifyResponse>(this.server, 'POST', '/v1/auth/verify', { challenge, signature });
    this.token = res.token;
    return res;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.token) await this.login();
    try {
      return await call<T>(this.server, method, path, body, this.token!);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 401)) throw e;
      await this.login();
      return call<T>(this.server, method, path, body, this.token!);
    }
  }

  log = () => this.request<{ entries: DeviceLogEntry[] }>('GET', '/v1/families/me/log');
  restoreLog = (entries: DeviceLogEntry[]) => this.request<unknown>('POST', '/v1/families/me/log/restore', { entries });
  keys = () => this.request<KeysResponse>('GET', '/v1/keys');
  push = (records: SyncRecord[]) => this.request<PushResponse>('POST', '/v1/sync/push', { records });
  pull = (since: number) => this.request<PullResponse>('GET', `/v1/sync/pull?since=${since}&limit=500`);

  /** Where to open the live socket, with a token known to work a moment ago. */
  async live() {
    await this.login();
    return { url: `${this.server.replace(/^http/i, 'ws')}/v1/live`, headers: { authorization: `Bearer ${this.token}` } };
  }
}
