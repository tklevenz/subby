import type * as BackgroundTaskModule from 'expo-background-task';
import type * as TaskManagerModule from 'expo-task-manager';
import { appReady } from './startup';
import { optionalModule } from './optionalModule';
import { AFTER_CHANGES_MS, AUTO_BACKUP_TASK, runAutoBackup } from './autoBackup';

const TaskManager = optionalModule(() => require('expo-task-manager') as typeof TaskManagerModule, 'expo-go');
const BackgroundTask = optionalModule(() => require('expo-background-task') as typeof BackgroundTaskModule, 'expo-go');

// Defined when the bundle loads (index.ts), like the sync tasks: a headless launch renders nothing.
TaskManager?.defineTask(AUTO_BACKUP_TASK, async () => {
  try {
    await appReady();
    await runAutoBackup({ minAgeMs: AFTER_CHANGES_MS });
    return BackgroundTask!.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask!.BackgroundTaskResult.Failed;
  }
});
