import { formatNumber, t } from '@subby/shared/i18n';
import { DAY_MS, MINUTE_MS, addDays, startOfDay } from '@subby/shared';
import { errorMessage } from '../features/errorMessage';
import { useAsyncAction } from '../features/useAsyncAction';
import React from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { GRACE_MS, type EntitlementResponse, type SyncAccess } from '@subby/shared/sync';
import { Button, Card, Row, Segmented, SectionLabel, Hint, LinkButton } from './ui';
import { PurchaseInUse, buy, refundLastTest, restore, restoreQuietly, useAccess, useAccessStore, useCanBuy, useDevTools, usePrice, useStoreUnavailable } from '../features/sync/access';
import { PurchaseCancelled, PurchasePending, requestSandboxRefund, sandboxPurchase } from '../features/sync/store';
import { syncNow } from '../features/sync/engine';
import { sessionFor, useSyncStore } from '../features/sync/state';
import { useSettingsStore } from '../store/useSettingsStore';
import { useFormatTime, useNow, weekdayDate } from '../store/timeHelpers';


/** A device's access in the device list (hosted only). */
export const accessLabel = (access: SyncAccess): string | undefined => (access === 'free' ? undefined : t(`access.${access}`));

/** Runs a purchase-like call, then syncs, so what waited goes up right away. */
function useStoreAction() {
  const { run: runAction, busy } = useAsyncAction();
  const run = (action: (api: ReturnType<typeof sessionFor>) => Promise<unknown>): Promise<unknown> => {
    const settings = useSettingsStore.getState().sync;
    if (!settings) return Promise.resolve(false);
    return runAction(
      async () => {
        await action(sessionFor(settings));
        syncNow().catch(() => {});
      },
      (e) => {
        if (e instanceof PurchaseCancelled) return;
        if (e instanceof PurchaseInUse) askToMove(e, run);
        else if (e instanceof PurchasePending) Alert.alert(e.message);
        else Alert.alert(t('access.failed'), errorMessage(e));
      },
    );
  };
  return { busy, run };
}

/**
 * The store account's purchase unlocks another family (an earlier one, or a partner's on a shared account): move it
 * only when asked. Within a month of its last move it can't move: say when it can.
 */
function askToMove(e: PurchaseInUse, run: (action: (api: ReturnType<typeof sessionFor>) => Promise<unknown>) => Promise<unknown>, onCancel?: () => void) {
  if (e.movableAt) {
    Alert.alert(t('access.inUseTitle'), t('access.inUseTooSoon', { date: weekdayDate(e.movableAt, Date.now()) }), [{ text: t('common.ok'), onPress: onCancel }]);
    return;
  }
  Alert.alert(
    t('access.inUseTitle'),
    t('access.inUseText'),
    [
      { text: t('common.cancel'), style: 'cancel', onPress: onCancel },
      { text: t('access.inUseMove'), style: 'destructive', onPress: () => void run((api) => restore(api, { move: true })) },
    ],
    { cancelable: true, onDismiss: onCancel },
  );
}

/** The Sync screen checks the store account once per app run (`useOfferRestore`). */
let offeredThisRun = false;

/**
 * Opening the Sync screen in a family without Family: the store account's purchase unlocks it by itself when no
 * other family has it, so nobody has to find "Restore a purchase". Tied to another family: the move is offered
 * (never done silently: it may be a partner's family on a shared account), once.
 */
function useOfferRestore(offerable: boolean, run: (action: (api: ReturnType<typeof sessionFor>) => Promise<unknown>) => Promise<unknown>) {
  React.useEffect(() => {
    const settings = useSettingsStore.getState().sync;
    if (!offerable || offeredThisRun || !settings) return;
    offeredThisRun = true;
    void restoreQuietly(sessionFor(settings)).then((outcome) => {
      if (outcome === 'restored') return void syncNow().catch(() => {});
      if (!(outcome instanceof PurchaseInUse)) return;
      const { unlockOfferDeclined, set } = useSettingsStore.getState();
      if (unlockOfferDeclined === settings.familyId) return;
      askToMove(outcome, run, () => void set('unlockOfferDeclined', settings.familyId));
    });
    // `run` changes every render; the check runs once, when it becomes possible.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offerable]);
}

/**
 * The grace this device is in came from a refund or a purchase moving away, not from the trial's end (its 48 hours
 * started after the trial's).
 */
const limitLowered = (e: EntitlementResponse | null) =>
  e?.trialEndsAt != null && e.graceEndsAt != null && e.graceEndsAt - GRACE_MS > e.trialEndsAt + MINUTE_MS;

/**
 * Hosted, past the trial: the family has as many devices as its purchases allow, so Add a device is off. Not before a
 * second device ever joined: that one starts the trial.
 */
export function familyIsFull(e: EntitlementResponse | null) {
  return e?.deviceLimit != null && !e.trialStartsOnJoin && e.devices.length >= e.deviceLimit;
}

/** Under a disabled Add a device: why, and what makes room. */
export function FamilyFullNote() {
  const entitlement = useAccessStore((s) => s.entitlement);
  if (!familyIsFull(entitlement)) return null;
  const key = entitlement!.tier === 'family' ? 'add.fullFamily' : entitlement!.tier === 'backup' ? 'add.fullBackup' : 'add.fullNone';
  return <Hint className="ml-1 leading-4">{t(key, { limit: entitlement!.deviceLimit! })}</Hint>;
}

/** Add a device, under the QR code (hosted): the trial starting with this device. */
export function AddDeviceNote() {
  const entitlement = useAccessStore((s) => s.entitlement);
  if (!entitlement?.trialEndsAt || !entitlement.trialStartsOnJoin) return null;
  return <Hint className="text-center">{t('add.startsTrial')}</Hint>;
}

/**
 * "today at 10:34", "tomorrow at 10:34", else "Thu, Nov 26 at 10:34": grace lasts 48 h, so it often ends the day
 * after tomorrow.
 */
function useFormatUntil() {
  const formatTime = useFormatTime();
  return (at: number, now = Date.now()) => {
    const time = formatTime(at);
    const day = startOfDay(at);
    if (day === startOfDay(now)) return t('access.untilToday', { time });
    if (day === addDays(startOfDay(now), 1)) return t('access.untilTomorrow', { time });
    return t('access.untilDate', { date: weekdayDate(at, now), time });
  };
}

/**
 * Hosted: the family's photos on the server against its allowance (2 GB, D2), with a note once it's nearly or
 * completely full (new photos then stay on the phones; entries still sync).
 */
export function PhotoStorage() {
  const entitlement = useAccessStore((s) => s.entitlement);
  if (!entitlement?.photoLimit) return null;
  const { photoBytes: used, photoLimit: limit } = entitlement;
  const share = used / limit;
  return (
    <>
      <Row label={t('access.photos')} value={t('access.photosValue', { used: formatBytes(used), limit: formatBytes(limit) })} />
      {share >= 1 ? (
        <Text className="text-amber-soft text-sm mx-4 mb-3 leading-5">
          {t('access.photosFull')}
        </Text>
      ) : share >= 0.9 ? (
        <Text className="text-amber-soft text-sm mx-4 mb-3 leading-5">
          {t('access.photosNearly')}
        </Text>
      ) : null}
    </>
  );
}

const formatBytes = (n: number) =>
  n >= 1024 ** 3
    ? t('access.gb', { n: formatNumber(n / 1024 ** 3, { maximumFractionDigits: 1 }) })
    : t('access.mb', { n: Math.max(n > 0 ? 1 : 0, Math.round(n / 1024 ** 2)) });

export function AccessCard() {
  const access = useAccess();
  const entitlement = useAccessStore((s) => s.entitlement);
  const tier = useAccessStore((s) => s.entitlement?.tier ?? 'none');
  const devices = useAccessStore((s) => s.entitlement?.devices.length ?? 0);
  const pending = useSyncStore((s) => s.pending);
  const formatUntil = useFormatUntil();
  const now = useNow(MINUTE_MS);
  const { busy, run } = useStoreAction();
  const [restoring, setRestoring] = React.useState(false);
  const familyPrice = usePrice('family');
  const backupPrice = usePrice('backup');
  const upgradePrice = usePrice('upgrade');
  const buyable = useCanBuy('family');
  const unavailable = useStoreUnavailable();
  const testStore = useAccessStore((s) => s.testPurchases);
  useOfferRestore(access !== null && access !== 'free' && tier !== 'family' && buyable, run);
  if (!access || access === 'free') return null;

  // A few minutes' slack: `now` ticks once a minute and clocks differ, so a fresh 14-day trial doesn't read 15.
  const daysLeft = entitlement?.trialEndsAt ? Math.max(1, Math.ceil((entitlement.trialEndsAt - now - 5 * MINUTE_MS) / DAY_MS)) : null;
  const until = formatUntil(entitlement?.graceEndsAt ?? now, now);
  const lowered = limitLowered(entitlement);
  const copy: Record<Exclude<SyncAccess, 'free'>, { title: string; body: string; tone: 'calm' | 'warn' }> = {
    trial: {
      title: daysLeft ? t('access.trialLeft', { count: daysLeft }) : t('access.trialTitle'),
      body:
        tier === 'backup'
          ? upgradePrice
            ? t('access.trialBodyBackup', { price: upgradePrice })
            : t('access.trialBodyBackupNoPrice')
          : familyPrice
            ? t('access.trialBody', { price: familyPrice })
            : t('access.trialBodyNoPrice'),
      tone: 'calm',
    },
    grace: lowered
      ? { title: t('access.graceLoweredTitle', { until }), body: t('access.graceLoweredBody'), tone: 'warn' }
      : { title: t('access.graceTitle', { until }), body: t('access.graceBody'), tone: 'warn' },
    readOnly: {
      title: t('access.readOnlyTitle'),
      body: pending ? t('access.readOnlyBodyWaiting', { count: pending }) : t('access.readOnlyBody'),
      tone: 'warn',
    },
    paid:
      tier === 'family'
        ? { title: t('access.familyTitle'), body: t('access.familyBody'), tone: 'calm' }
        : { title: t('access.backupTitle'), body: t('access.backupBody'), tone: 'calm' },
  };
  const { title, body, tone } = copy[access];
  const urgent = access === 'grace' || access === 'readOnly';
  const restorePurchase = () => {
    setRestoring(true);
    void run((api) => restore(api)).finally(() => setRestoring(false));
  };
  const tierLine =
    tier === 'family'
      ? t('access.tierFamily', { count: devices, limit: entitlement?.deviceLimit ?? 10 })
      : tier === 'backup'
        ? t('access.tierBackup')
        : null;

  return (
    <View className={`rounded-2xl px-4 py-4 mt-6 border ${tone === 'warn' ? 'bg-amber/10 border-amber/40' : 'bg-surface border-line'}`}>
      <Text className="text-ink text-base font-semibold">{title}</Text>
      {tierLine ? <Text className="text-ink-muted text-sm mt-0.5">{tierLine}</Text> : null}
      <Text className="text-ink-soft text-[15px] leading-[22px] mt-1">{body}</Text>
      {tier !== 'family' ? (
        <>
          {tier === 'backup' ? (
            <Button
              label={upgradePrice ? t('access.upgradeButton', { price: upgradePrice }) : t('access.upgradeButtonNoPrice')}
              variant={urgent ? 'primary' : 'ghost'}
              onPress={() => run((api) => buy(api, 'upgrade'))}
              disabled={busy || !buyable}
            />
          ) : (
            <>
              <Button
                label={familyPrice ? t('access.familyButton', { price: familyPrice }) : t('access.familyButtonNoPrice')}
                variant={urgent ? 'primary' : 'ghost'}
                onPress={() => run((api) => buy(api, 'family'))}
                disabled={busy || !buyable}
              />
              {devices <= 1 ? (
                <Button
                  label={backupPrice ? t('access.backupButton', { price: backupPrice }) : t('access.backupButtonNoPrice')}
                  variant="ghost"
                  onPress={() => run((api) => buy(api, 'backup'))}
                  disabled={busy || !buyable}
                />
              ) : null}
            </>
          )}
          <LinkButton label={t('access.restore')} onPress={restorePurchase} disabled={busy || !buyable} busy={busy && restoring} />
          {testStore || unavailable ? (
            <Text className="text-ink-faint text-xs text-center mt-2">{t(testStore ? 'access.testStore' : 'access.storeUnavailable')}</Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

/** How long before the trial ends Home says so (on each device the family's purchases don't cover). */
export const TRIAL_WARN_MS = 3 * DAY_MS;

/**
 * The trial ends within `TRIAL_WARN_MS`. Not while the device is alone: a second device joining starts the trial
 * over, and until then there's nobody to share with.
 */
function trialEndsSoon(e: EntitlementResponse | null, now: number) {
  if (!e?.trialEndsAt || e.trialStartsOnJoin) return false;
  const left = e.trialEndsAt - now;
  return 0 < left && left <= TRIAL_WARN_MS;
}

/** Home: shown only when what this device logs isn't reaching the family (or soon won't: the trial ends in 3 days). */
export function AccessBanner() {
  const access = useAccess();
  const entitlement = useAccessStore((s) => s.entitlement);
  const formatUntil = useFormatUntil();
  const now = useNow(MINUTE_MS); // "tomorrow" becomes "today" at midnight
  const trialEnding = access === 'trial' && trialEndsSoon(entitlement, now);
  if (access !== 'readOnly' && access !== 'grace' && !trialEnding) return null;
  const text = trialEnding
    ? t('access.bannerTrialEnds', { until: formatUntil(entitlement!.trialEndsAt!, now) })
    : access === 'readOnly'
      ? t('access.bannerReadOnly')
      : t(limitLowered(entitlement) ? 'access.bannerGraceLowered' : 'access.bannerGrace', { until: formatUntil(entitlement?.graceEndsAt ?? now, now) });
  return (
    <Pressable onPress={() => router.push('/sync')} accessibilityRole="button" className="mx-4 mb-2 rounded-xl px-4 py-3 bg-amber/10 border border-amber/40">
      <Text className="text-ink text-sm leading-5">{text}</Text>
    </Pressable>
  );
}

const DEV = {
  title: 'Developer · sync access', // i18n-ignore
  pretends: 'Pretends only on this screen and Home; the server decides what syncs.', // i18n-ignore
  testStore: ' This server has the test store: buying here costs nothing.', // i18n-ignore
  refund: 'Refund the last test purchase', // i18n-ignore
  sandboxTitle: 'App Store sandbox', // i18n-ignore
  sandboxRefund: 'Request a refund of the purchase', // i18n-ignore
  sandboxHint: 'Apple decides the sandbox refund; the server should then lower the family’s limit again.', // i18n-ignore
};

/** Dev builds and test-store servers: pretend to be in any state, and refund test purchases. */
export function AccessDevTools() {
  const show = useDevTools();
  const pretend = useAccessStore((s) => s.pretend);
  const testStore = useAccessStore((s) => s.testPurchases);
  const hasTest = useAccessStore((s) => s.testTokens.length > 0);
  const { busy, run } = useStoreAction();
  const sandbox = useSandboxUnlock();
  if (!show) return sandbox ? <SandboxRefund busy={busy} run={run} /> : null;
  // Developer tools stay in English (dev builds and test-store servers only).
  const options: { value: SyncAccess | 'real'; label: string }[] = [
    { value: 'real', label: 'Real' }, // i18n-ignore
    { value: 'trial', label: 'Trial' }, // i18n-ignore
    { value: 'grace', label: 'Grace' }, // i18n-ignore
    { value: 'readOnly', label: 'Locked' }, // i18n-ignore
    { value: 'paid', label: 'Paid' }, // i18n-ignore
  ];
  return (
    <>
      <SectionLabel>{DEV.title}</SectionLabel>
      <Segmented options={options} value={pretend ?? 'real'} onChange={(v) => useAccessStore.setState({ pretend: v === 'real' ? null : (v as SyncAccess) })} />
      <Hint className="ml-1">
        {DEV.pretends}
        {testStore ? DEV.testStore : ''}
      </Hint>
      {hasTest ? (
        <Card>
          <Row label={DEV.refund} onPress={busy ? undefined : () => run(refundLastTest)} />
        </Card>
      ) : null}
      {sandbox ? <SandboxRefund busy={busy} run={run} /> : null}
    </>
  );
}

/** iOS: whether this Apple account has a sandbox purchase (checked once per screen). */
function useSandboxUnlock() {
  const [sandbox, setSandbox] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    sandboxPurchase().then(
      (s) => live && setSandbox(s !== null),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return sandbox;
}

/**
 * Apple's refund sheet, only for a sandbox purchase (Xcode and TestFlight builds), to test that a refund reaches the
 * server. Real customers ask Apple or Google; the app has no refund button for them.
 */
function SandboxRefund({ busy, run }: ReturnType<typeof useStoreAction>) {
  return (
    <>
      <SectionLabel>{DEV.sandboxTitle}</SectionLabel>
      <Card>
        <Row label={DEV.sandboxRefund} onPress={busy ? undefined : () => void run(() => requestSandboxRefund())} />
      </Card>
      <Hint className="ml-1">{DEV.sandboxHint}</Hint>
    </>
  );
}
