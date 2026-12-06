package expo.modules.subbybackgroundtime

import android.content.Context
import android.os.Build
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Android 15+ cuts an app off the network about 5 s after it leaves the screen, so a sync started as the screen
 * locks doesn't reach the server. A running expedited job gives the app's process network access again (and keeps
 * it from being frozen): `begin` starts one that does nothing but wait until `end`, or the time limit.
 */
class SubbyBackgroundTimeModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("SubbyBackgroundTime")

    Function("begin") { seconds: Int ->
      val context = appContext.reactContext?.applicationContext ?: return@Function
      HoldWorker.begin(context, seconds)
    }

    Function("end") { HoldWorker.end() }
  }
}

class HoldWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val until = signal
    withTimeoutOrNull(inputData.getInt(SECONDS, 30) * 1000L) { until.await() }
    return Result.success()
  }

  // Before Android 12, expedited work runs as a foreground service and needs this; `begin` doesn't start one there.
  override suspend fun getForegroundInfo(): ForegroundInfo = throw IllegalStateException("Android 12+ only")

  companion object {
    private const val NAME = "subby-finish-sync"
    private const val SECONDS = "seconds"

    @Volatile private var signal = CompletableDeferred<Unit>()

    fun begin(context: Context, seconds: Int) {
      // Older versions keep a backgrounded app online.
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
      if (signal.isCompleted) signal = CompletableDeferred()
      val request = OneTimeWorkRequestBuilder<HoldWorker>()
        // Out of quota (rare: each hold lasts seconds), the sync waits for the next foreground or background run.
        .setExpedited(OutOfQuotaPolicy.DROP_WORK_REQUEST)
        // A job without a network constraint isn't promised network access.
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .setInputData(workDataOf(SECONDS to seconds))
        .build()
      // JS asks only when no hold is on, so one still here has ended (or is about to): start afresh.
      WorkManager.getInstance(context).enqueueUniqueWork(NAME, ExistingWorkPolicy.REPLACE, request)
    }

    fun end() {
      signal.complete(Unit)
    }
  }
}
