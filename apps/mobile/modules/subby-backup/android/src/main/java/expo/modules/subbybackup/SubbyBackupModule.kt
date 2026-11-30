package expo.modules.subbybackup

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.provider.Settings
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** What `SubbyBackupAgent` noted, and a way to the phone's backup settings. */
class SubbyBackupModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("SubbyBackup")

    Function("status") {
      val prefs = context.getSharedPreferences(SubbyBackupAgent.PREFS, Context.MODE_PRIVATE)
      fun at(key: String): Long? = if (prefs.contains(key)) prefs.getLong(key, 0) else null
      mapOf(
        "lastBackupAt" to at(SubbyBackupAgent.LAST_BACKUP),
        "restoredAt" to at(SubbyBackupAgent.RESTORED),
        "quotaExceededAt" to at(SubbyBackupAgent.QUOTA_EXCEEDED),
      )
    }

    /** Google's backup settings (Settings → Google → Backup), else the Settings app. */
    Function("openBackupSettings") {
      val google = Intent().setComponent(ComponentName("com.google.android.gms", "com.google.android.gms.backup.component.BackupSettingsActivity"))
      val fallback = Intent(Settings.ACTION_SETTINGS)
      for (intent in listOf(google, fallback)) {
        try {
          val activity = appContext.currentActivity
          if (activity != null) activity.startActivity(intent) else context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
          return@Function true
        } catch (e: ActivityNotFoundException) {
          continue
        } catch (e: SecurityException) {
          continue
        }
      }
      false
    }
  }
}
