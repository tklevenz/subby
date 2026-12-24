import { getLocale, t } from '@subby/shared/i18n';
import { useEffect } from 'react';
import { Alert, AppState } from 'react-native';
import { router } from 'expo-router';
import { useChildStore } from '../../store/useChildStore';
import { useLogStore } from '../../store/useLogStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { pendingCount, requestSync, syncBeforeSuspend } from './engine';
import { closeLive, openLive } from './live';
import { useSyncStore } from './state';
import { useAccessStore } from './access';
import { setUpBackgroundSync, stopBackgroundSync } from './background';

/**
 * Keeps this phone in sync while the app runs: on start, on every local write (debounced), when the app
 * comes to the foreground, and on live notifications from the server while it’s open. Leaving the foreground sends
 * what's waiting at once, with background time held until it's on the server (`syncBeforeSuspend`).
 */
export function useSyncEngine(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const start = () => {
      if (!useSettingsStore.getState().sync) return;
      useSyncStore.setState((s) => (s.phase === 'off' ? { phase: 'idle' } : s));
      void pendingCount().then((pending) => useSyncStore.setState({ pending }));
      requestSync(0);
      void openLive(() => requestSync(300));
      setUpBackgroundSync().catch((e: unknown) => console.warn('Background sync setup failed', e)); // i18n-ignore
    };
    start();
    const unsubs = [
      // Local writes only: a run reloads the stores after applying something, which mustn't start another one.
      useLogStore.subscribe((s, prev) => s.writeRevision !== prev.writeRevision && requestSync()),
      useChildStore.subscribe((s, prev) => s.writeRevision !== prev.writeRevision && requestSync()),
      // A purchase sent outside a run (the store check sending one never sent, buying, Restore) unlocked this
      // read-only device: what it logged meanwhile goes up now, not at the next write or foreground. (An unlock a
      // run reads pushes in that run; the run asked for here then finds nothing to send.)
      useAccessStore.subscribe(
        (s, prev) => prev.entitlement?.access === 'readOnly' && !!s.entitlement && s.entitlement.access !== 'readOnly' && requestSync(0),
      ),
      // Set up or turned off on the Sync screen.
      useSettingsStore.subscribe((s, prev) => {
        if (!!s.sync === !!prev.sync) return;
        if (s.sync) start();
        else {
          closeLive();
          stopBackgroundSync().catch(() => {});
        }
      }),
    ];
    // A phone this one didn't add showed up: say so once, after the sync that brought its name.
    unsubs.push(
      useSyncStore.subscribe((s) => {
        if (s.phase !== 'idle' || !s.newDevices.length) return;
        const names = useSettingsStore.getState().sync?.names ?? {};
        const joined = s.newDevices.map((id) => names[id] ?? t('sync.newPhone.unnamed')).join(t('list.join'));
        // It may open the sentence ("a new phone can now…"): capitalized, in every language.
        const list = joined.charAt(0).toLocaleUpperCase(getLocale()) + joined.slice(1);
        useSyncStore.setState({ newDevices: [] });
        Alert.alert(t('sync.newPhone.title'), t('sync.newPhone.body', { phones: list }), [
          { text: t('common.ok') },
          { text: t('sync.newPhone.review'), onPress: () => router.push('/sync') },
        ]);
      }),
    );
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') start();
      else {
        void syncBeforeSuspend();
        closeLive();
      }
    });
    return () => {
      unsubs.forEach((u) => u());
      appState.remove();
      closeLive();
    };
  }, [ready]);
}
