// Android Auto Backup for automatic backups (LAUNCH.md P5). expo-secure-store's rules (turned off in app.json with
// `configureAndroidBackup: false`) included only shared preferences, so Google's backup never had the log. These keep
// its exclusions and add the automatic backup files (features/autoBackup: files/backups/). The database stays out:
// its key is in the Android Keystore, which never leaves the phone, so a restored copy couldn't be opened anyway.
// Photos stay out too: past 25 MB Google skips the whole app. The backup agent (modules/subby-backup) notes when
// Google backed up, which the Backup screen shows; its notes are excluded so a new phone doesn't show the old one's.
const fs = require('fs');
const path = require('path');
const { AndroidConfig, withAndroidManifest, withDangerousMod } = require('expo/config-plugins');

const AGENT = 'expo.modules.subbybackup.SubbyBackupAgent';
const BACKUP_RULES = 'subby_backup_rules';
const EXTRACTION_RULES = 'subby_data_extraction_rules';

const rules = `
    <include domain="sharedpref" path="."/>
    <exclude domain="sharedpref" path="SecureStore"/>
    <exclude domain="sharedpref" path="SecureStore.xml"/>
    <exclude domain="sharedpref" path="subby_backup_status.xml"/>
    <include domain="file" path="backups/"/>`;

// Android 11 and older.
const FULL_BACKUP_CONTENT = `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>${rules}
</full-backup-content>
`;

// Android 12 and newer: the same for Google's backup and for a transfer to a new phone.
const DATA_EXTRACTION_RULES = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>${rules}
  </cloud-backup>
  <device-transfer>${rules}
  </device-transfer>
</data-extraction-rules>
`;

module.exports = function withAutoBackup(config) {
  config = withDangerousMod(config, [
    'android',
    (c) => {
      const dir = path.join(c.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'xml');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${BACKUP_RULES}.xml`), FULL_BACKUP_CONTENT);
      fs.writeFileSync(path.join(dir, `${EXTRACTION_RULES}.xml`), DATA_EXTRACTION_RULES);
      return c;
    },
  ]);
  return withAndroidManifest(config, (c) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults);
    app.$['android:allowBackup'] = 'true';
    app.$['android:backupAgent'] = AGENT;
    app.$['android:fullBackupOnly'] = 'true';
    app.$['android:fullBackupContent'] = `@xml/${BACKUP_RULES}`;
    app.$['android:dataExtractionRules'] = `@xml/${EXTRACTION_RULES}`;
    return c;
  });
};
