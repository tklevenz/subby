package expo.modules.subbybackup

import android.app.backup.BackupAgent
import android.app.backup.BackupDataInput
import android.app.backup.BackupDataOutput
import android.app.backup.FullBackupDataOutput
import android.content.Context
import android.os.Build
import android.os.ParcelFileDescriptor

/**
 * The app's backup agent (`android:backupAgent`, with `fullBackupOnly`, set by plugins/withAutoBackup): Auto Backup
 * as usual, by the XML rules, plus a note of when it ran. Apps can't ask Android whether backup is on, so the
 * Backup screen goes by when Google last backed us up. Runs in a restricted process: no React Native here.
 */
class SubbyBackupAgent : BackupAgent() {
  // Key/value backup isn't used (fullBackupOnly).
  override fun onBackup(oldState: ParcelFileDescriptor?, data: BackupDataOutput?, newState: ParcelFileDescriptor?) {}

  override fun onRestore(data: BackupDataInput?, appVersionCode: Int, newState: ParcelFileDescriptor?) {}

  override fun onFullBackup(data: FullBackupDataOutput) {
    super.onFullBackup(data)
    // A transfer to a new phone while setting it up isn't a backup.
    val transfer = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && (data.transportFlags and FLAG_DEVICE_TO_DEVICE_TRANSFER) != 0
    if (!transfer) note(this, LAST_BACKUP)
  }

  override fun onQuotaExceeded(backupDataBytes: Long, quotaBytes: Long) {
    note(this, QUOTA_EXCEEDED)
  }

  override fun onRestoreFinished() {
    super.onRestoreFinished()
    note(this, RESTORED)
  }

  companion object {
    /** Excluded from the backup itself (the rules), so a restored phone doesn't show the old phone's dates. */
    const val PREFS = "subby_backup_status"
    const val LAST_BACKUP = "lastBackupAt"
    const val RESTORED = "restoredAt"
    const val QUOTA_EXCEEDED = "quotaExceededAt"

    fun note(context: Context, key: String) {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putLong(key, System.currentTimeMillis()).commit()
    }
  }
}
