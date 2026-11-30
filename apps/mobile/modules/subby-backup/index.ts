import { requireOptionalNativeModule } from 'expo';

export type GoogleBackupStatus = {
  /** When Google last backed the app up (Auto Backup ran our agent), if ever on this install. */
  lastBackupAt: number | null;
  /** When the app's data was restored from a backup at install. */
  restoredAt: number | null;
  /** When Google skipped a backup for being over its 25 MB. */
  quotaExceededAt: number | null;
};

type SubbyBackup = {
  status(): GoogleBackupStatus;
  /** Opens Google's backup settings, else the Settings app. */
  openBackupSettings(): boolean;
};

/** Android only (not in Expo Go); null elsewhere. iOS has no way to tell about iCloud backups. */
export const googleBackup = requireOptionalNativeModule<SubbyBackup>('SubbyBackup');
