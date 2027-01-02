import { useCallback, useEffect } from 'react';
import { AppState, Linking, Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';
import Constants from 'expo-constants';
import { activeDays, shouldAskForReview } from '@subby/shared';
import type * as StoreReviewModule from 'expo-store-review';
import { optionalModule } from './optionalModule';
import { useLogStore } from '../store/useLogStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { useSheetStore } from '../store/useSheetStore';

/**
 * The stores' own rating prompt (X9): asked for now and then on History or Trends, where someone is looking back
 * rather than logging, never in the middle of a log. When is `shouldAskForReview` (shared); whether it shows is
 * the store's call. Only the native prompt: no "Do you like Subby?" first, which both stores forbid.
 */

/** How long History or Trends must stay on screen first. */
export const REVIEW_DELAY_MS = 3000;

const APP_STORE_REVIEW = 'https://apps.apple.com/app/id6838743285?action=write-review'; // i18n-ignore
const PLAY_STORE = 'https://play.google.com/store/apps/details?id=baby.subby.app'; // i18n-ignore

// A native module: missing in Expo Go and in a dev build from before it was added.
const storeReview = () => optionalModule(() => require('expo-store-review') as typeof StoreReviewModule, 'expo-go');

let asking = false;

export async function maybeAskForReview(now = Date.now()): Promise<void> {
  const settings = useSettingsStore.getState();
  const state = settings.reviewPrompt;
  const version = Constants.expoConfig?.version;
  if (asking || !state || !version) return;
  if (AppState.currentState !== 'active' || useSheetStore.getState().sheet) return;
  if (!shouldAskForReview({ now, state, version, activeDays: activeDays(useLogStore.getState().logs, now) })) return;
  const mod = storeReview();
  if (!mod) return;
  asking = true;
  try {
    // False on TestFlight: nothing noted, so the App Store build still asks.
    if (!(await mod.isAvailableAsync())) return;
    // Noted before asking: the stores don't say whether it showed, and it mustn't ask again on every visit.
    await settings.set('reviewPrompt', { ...state, askedAt: now, askedVersion: version });
    await mod.requestReview();
  } catch {
    // Best effort: a failed ask is just no ask.
  } finally {
    asking = false;
  }
}

/** Starts the first week's clock: on the tabs, so on a device with a child (an update starts it for existing users). */
export function useReviewClock() {
  const hydrated = useSettingsStore((s) => s.hydrated);
  const started = useSettingsStore((s) => s.reviewPrompt !== null);
  useEffect(() => {
    if (hydrated && !started) void useSettingsStore.getState().set('reviewPrompt', { since: Date.now(), askedAt: null, askedVersion: null });
  }, [hydrated, started]);
}

/** On History and Trends: maybe ask once the screen has been up for `REVIEW_DELAY_MS`. */
export function useReviewPrompt() {
  useFocusEffect(
    useCallback(() => {
      const timer = setTimeout(() => void maybeAskForReview(), REVIEW_DELAY_MS);
      return () => clearTimeout(timer);
    }, []),
  );
}

/** Settings' "Rate Subby": the store page, where the person writes a review when they want to. */
export function openStoreReview() {
  void Linking.openURL(Platform.OS === 'ios' ? APP_STORE_REVIEW : PLAY_STORE);
}
