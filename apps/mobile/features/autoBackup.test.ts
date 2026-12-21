import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDb } from '../test/memoryDb';

// The phone's files and keychain are fakes; the database, stores and the backup format are real.
vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
vi.mock('expo-localization', () => ({ getLocales: () => [], getCalendars: () => [] }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, AppState: { addEventListener: () => ({ remove: () => {} }) } }));
const phone = vi.hoisted(() => ({
  files: new Map<string, { bytes: Uint8Array; at: number }>(),
  photos: new Map<string, Uint8Array>(),
  keychain: new Map<string, string>(),
}));
vi.mock('expo-file-system', () => {
  class Directory {
    readonly uri: string;
    constructor(parent: { uri: string }, name: string) {
      this.uri = `${parent.uri}${name}/`;
    }
    create() {}
  }
  class File {
    uri: string;
    constructor(dir: { uri: string }, name: string) {
      this.uri = `${dir.uri}${name}`;
    }
    get name() {
      return this.uri.split('/').pop()!;
    }
    get exists() {
      return phone.files.has(this.uri);
    }
    get modificationTime() {
      return phone.files.get(this.uri)?.at ?? null;
    }
    create() {
      phone.files.set(this.uri, { bytes: new Uint8Array(), at: Date.now() });
    }
    write(bytes: Uint8Array) {
      phone.files.set(this.uri, { bytes, at: Date.now() });
    }
    delete() {
      phone.files.delete(this.uri);
    }
    async bytes() {
      return phone.files.get(this.uri)!.bytes;
    }
    async move(to: File) {
      const f = phone.files.get(this.uri)!;
      phone.files.delete(this.uri);
      phone.files.set(to.uri, f);
      this.uri = to.uri;
    }
  }
  return { File, Directory, Paths: { cache: { uri: 'file:///cache/' }, document: { uri: 'file:///docs/' } } };
});
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  getItem: (k: string) => phone.keychain.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => void phone.keychain.set(k, v),
  deleteItemAsync: async (k: string) => void phone.keychain.delete(k),
}));
vi.mock('expo-sharing', () => ({ shareAsync: vi.fn() }));
vi.mock('../modules/subby-downloads', () => ({ downloads: null }));
vi.mock('./optionalModule', () => ({ optionalModule: () => null }));
vi.mock('./photos', () => ({
  readPhotoBytes: async (ref: string) => phone.photos.get(ref) ?? null,
  savePhotoBytes: (name: string, data: Uint8Array) => (phone.photos.set(name, data), name),
  deletePhoto: () => {},
}));
vi.mock('./sync/engine', () => ({ requestSync: vi.fn(), noChildLeft: vi.fn() }));
vi.mock('@subby/shared/domain/backup', async (importOriginal) => {
  const real = await importOriginal<typeof import('@subby/shared/domain/backup')>();
  // Fast scrypt for tests: the header carries the parameters, so the passphrase still opens it.
  return { ...real, deriveBackupKey: (p: string, onProgress?: (n: number) => void) => real.deriveBackupKey(p, onProgress, { logN: 10, r: 8, p: 1 }) };
});

const { db } = await import('../db/client');
const { useChildStore } = await import('../store/useChildStore');
const { useLogStore } = await import('../store/useLogStore');
const { useSettingsStore } = await import('../store/useSettingsStore');
const { decryptBackup, readBackup } = await import('@subby/shared/domain/backup');
const auto = await import('./autoBackup');

const DIR = 'file:///docs/backups/';
const names = () => [...phone.files.keys()].map((k) => k.replace(DIR, '')).sort();
const backupAt = (name: string) => phone.files.get(DIR + name)!.bytes;
const NOW = new Date('2026-11-30T12:00:00+01:00').getTime();

async function seed() {
  const ada = await useChildStore.getState().addChild({ name: 'Ada', birthDate: '2026-05-01' });
  await useSettingsStore.getState().set('activeChildId', ada.id);
  await useLogStore.getState().loadLogs(ada.id);
  await useLogStore.getState().addLog({ type: 'feed', method: 'bottle', amountMl: 120 });
  return ada;
}
const logSomething = () => useLogStore.getState().addLog({ type: 'diaper', condition: 'wet' });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  clearDb(db as never);
  phone.files.clear();
  phone.photos.clear();
  phone.keychain.clear();
  await useSettingsStore.getState().hydrate();
  useChildStore.setState({ children: [] });
  useLogStore.setState({ activeChildId: null, logs: [], loadedSince: 0, revision: 0 });
  useSettingsStore.setState({ activeChildId: null, autoBackup: null });
});

describe('automatic backups', () => {
  it('do nothing until turned on', async () => {
    await seed();
    expect(await auto.runAutoBackup({ force: true })).toBe('off');
    expect(names()).toEqual([]);
  });

  it('back up plain without a passphrase, only after changes, at most as often as asked', async () => {
    await seed();
    expect(await auto.setUpAutoBackup(null)).toBe('done');
    expect(names()).toEqual(['subby-auto.zip']);
    expect(readBackup(backupAt('subby-auto.zip')).backup.logs).toHaveLength(1);
    expect(useSettingsStore.getState().autoBackup).toMatchObject({ on: true, encrypted: false, lastAt: NOW, since: NOW });

    expect(await auto.runAutoBackup({ minAgeMs: auto.AFTER_CHANGES_MS })).toBe('unchanged');
    await logSomething();
    vi.setSystemTime(NOW + 30 * 60_000);
    expect(await auto.runAutoBackup({ minAgeMs: auto.AFTER_CHANGES_MS })).toBe('tooSoon');
    vi.setSystemTime(NOW + auto.AFTER_CHANGES_MS);
    expect(await auto.runAutoBackup({ minAgeMs: auto.AFTER_CHANGES_MS })).toBe('done');
    // The one before is kept.
    expect(names()).toEqual(['subby-auto-prev.zip', 'subby-auto.zip']);
    expect(readBackup(backupAt('subby-auto.zip')).backup.logs).toHaveLength(2);
    expect(readBackup(backupAt('subby-auto-prev.zip')).backup.logs).toHaveLength(1);
  });

  it('encrypt with the passphrase, keeping only a derived key, and clear the plain files', async () => {
    await seed();
    await auto.setUpAutoBackup(null);
    await auto.setUpAutoBackup('correct horse');
    expect(names()).toEqual(['subby-auto.subby']);
    expect([...phone.keychain.values()].join()).not.toContain('correct horse');
    const zip = await decryptBackup(backupAt('subby-auto.subby'), 'correct horse');
    expect(readBackup(zip).backup.children[0]?.name).toBe('Ada');
    expect(useSettingsStore.getState().autoBackup?.encrypted).toBe(true);
  });

  it('wait for the passphrase on a phone without the key, never writing plain instead', async () => {
    await seed();
    await auto.setUpAutoBackup('correct horse');
    phone.keychain.clear(); // restored onto a new phone: the key didn't come along
    await logSomething();
    expect(auto.autoBackupNeedsKey()).toBe(true);
    expect(await auto.runAutoBackup({ force: true })).toBe('needsKey');
    expect(names()).toEqual(['subby-auto.subby']);
  });

  it('leave photos out when the backup would be too big for the phone’s backup', async () => {
    phone.photos.set('big.jpg', new Uint8Array(auto.AUTO_BACKUP_MAX_BYTES + 1).fill(7));
    const ada = await seed();
    await useChildStore.getState().updateChild(ada.id, { photoUri: 'big.jpg' });
    await auto.setUpAutoBackup(null);
    const backup = readBackup(backupAt('subby-auto.zip'));
    expect(backup.photos.size).toBe(0);
    expect(backup.backup.children[0]?.photo).toBeUndefined();
    expect(useSettingsStore.getState().autoBackup?.photosLeftOut).toBe(true);
  });

  it('find a backup the phone restored, and keep it aside when starting over instead', async () => {
    phone.files.set(`${DIR}subby-auto.subby`, { bytes: new Uint8Array([1, 2, 3]), at: NOW - 86_400_000 });
    expect(auto.findAutoBackup()).toMatchObject({ at: NOW - 86_400_000, encrypted: true });
    await seed();
    await auto.setUpAutoBackup(null);
    expect(names()).toEqual(['subby-auto-older.subby', 'subby-auto.zip']);
    expect(auto.findAutoBackup()).toMatchObject({ encrypted: false, at: NOW });
  });

  it('read a restored file time Android set in seconds, and show no date for one that makes no sense', () => {
    const secs = Math.floor((NOW - 86_400_000) / 1000);
    phone.files.set(`${DIR}subby-auto.subby`, { bytes: new Uint8Array([1]), at: secs });
    expect(auto.findAutoBackup()?.at).toBe(secs * 1000);
    expect(auto.fileTimeMs(NOW, NOW)).toBe(NOW);
    expect(auto.fileTimeMs(NOW + 2 * 86_400_000, NOW)).toBeNull();
    expect(auto.fileTimeMs(Date.UTC(2020, 0, 1), NOW)).toBeNull();
    expect(auto.fileTimeMs(0, NOW)).toBeNull();
    expect(auto.fileTimeMs(null, NOW)).toBeNull();
  });

  it('remove the files and the key when turned off', async () => {
    await seed();
    await auto.setUpAutoBackup('correct horse');
    await auto.turnOffAutoBackup();
    expect(names()).toEqual([]);
    expect(phone.keychain.size).toBe(0);
    expect(useSettingsStore.getState().autoBackup?.on).toBe(false);
    expect(await auto.runAutoBackup({ force: true })).toBe('off');
  });
});

describe("Google's backup", () => {
  const DAY = 86_400_000;
  const none = { lastBackupAt: null, quotaExceededAt: null };
  it('waits a few days for the first one, then says it looks off', () => {
    expect(auto.googleBackupHealth(none, NOW, NOW + DAY)).toEqual({ kind: 'waiting' });
    expect(auto.googleBackupHealth(none, NOW, NOW + 8 * DAY)).toEqual({ kind: 'waiting' });
    expect(auto.googleBackupHealth(none, NOW, NOW + 11 * DAY)).toEqual({ kind: 'off', at: null });
  });
  it('is fine while backups keep coming, and off when they stop', () => {
    const at = NOW + DAY;
    expect(auto.googleBackupHealth({ ...none, lastBackupAt: at }, NOW, at + DAY)).toEqual({ kind: 'ok', at });
    expect(auto.googleBackupHealth({ ...none, lastBackupAt: at }, NOW, at + 8 * DAY)).toEqual({ kind: 'ok', at });
    expect(auto.googleBackupHealth({ ...none, lastBackupAt: at }, NOW, at + 11 * DAY)).toEqual({ kind: 'off', at });
  });
  it('says when Google skipped the app for its size, until a backup works again', () => {
    expect(auto.googleBackupHealth({ lastBackupAt: NOW, quotaExceededAt: NOW + DAY }, NOW, NOW + DAY)).toEqual({ kind: 'tooBig', at: NOW + DAY });
    expect(auto.googleBackupHealth({ lastBackupAt: NOW + 2 * DAY, quotaExceededAt: NOW + DAY }, NOW, NOW + 2 * DAY)).toMatchObject({ kind: 'ok' });
  });
});
