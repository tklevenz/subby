import { beforeEach, describe, expect, it, vi } from 'vitest';

// The native module: what each content provider says a file is called.
const provider = vi.hoisted(() => ({ installed: true, names: new Map<string, string | null>(), fails: false }));
vi.mock('expo', () => ({
  requireOptionalNativeModule: () =>
    provider.installed
      ? {
          isAvailable: true,
          saveToDownloads: async () => '',
          displayName: async (uri: string) => {
            if (provider.fails) throw new Error('provider gone');
            return provider.names.get(uri) ?? null;
          },
        }
      : null,
}));

const load = async () => {
  vi.resetModules();
  return (await import('./index')).pickedFileName;
};
const DOWNLOAD = 'content://com.android.providers.downloads.documents/document/msf%3A29';

beforeEach(() => {
  provider.installed = true;
  provider.names.clear();
  provider.fails = false;
});

describe('the name of a picked file', () => {
  it("asks the provider for a content:// file, whose uri ends in an id, not the name", async () => {
    provider.names.set(DOWNLOAD, 'subby-backup-2026-12-24.subby');
    expect(await (await load())({ uri: DOWNLOAD, name: 'msf:29' })).toBe('subby-backup-2026-12-24.subby');
  });

  it('takes the name from the uri for a file:// copy (iOS, or a picker copy in the cache)', async () => {
    provider.names.set('file:///cache/DocumentPicker/x.subby', 'other');
    expect(await (await load())({ uri: 'file:///cache/DocumentPicker/x.subby', name: 'x.subby' })).toBe('x.subby');
  });

  it("falls back to the uri's last part when the provider has no name, fails, or there's no native module", async () => {
    expect(await (await load())({ uri: DOWNLOAD, name: 'msf:29' })).toBe('msf:29');
    provider.fails = true;
    expect(await (await load())({ uri: DOWNLOAD, name: 'msf:29' })).toBe('msf:29');
    provider.installed = false;
    expect(await (await load())({ uri: DOWNLOAD, name: 'msf:29' })).toBe('msf:29');
  });
});
