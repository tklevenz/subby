import { requireOptionalNativeModule } from 'expo';

type SubbyDownloads = {
  isAvailable: boolean;
  /** Copies a local file (file:// uri) into the public Downloads folder; returns its final name. */
  saveToDownloads(sourceUri: string, name: string, mimeType: string): Promise<string>;
  /** A `content://` file's display name from its provider (any Android version); null if it has none. */
  displayName(contentUri: string): Promise<string | null>;
};

/** Android only (and not in Expo Go); null elsewhere. */
const native = requireOptionalNativeModule<SubbyDownloads>('SubbyDownloads');
export const downloads = native?.isAvailable ? native : null;

/**
 * The name the person saw for a file they picked. A `content://` uri on Android ends in the provider's id
 * (`msf:29`), not the name, so ask the provider; other uris end in the name. Falls back to the uri's last part.
 */
export async function pickedFileName(file: { uri: string; name: string }): Promise<string> {
  if (!native || !file.uri.startsWith('content://')) return file.name;
  try {
    return (await native.displayName(file.uri)) ?? file.name;
  } catch {
    return file.name;
  }
}
