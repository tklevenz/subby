import { t } from '@subby/shared/i18n';
import React, { useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { errorMessage } from '../features/errorMessage';
import { autoBackupNeedsKey, googleBackupHealth, runAutoBackup, setUpAutoBackup, turnOffAutoBackup, useAutoBackupSetup } from '../features/autoBackup';
import { googleBackup } from '../modules/subby-backup';
import { useSettingsStore } from '../store/useSettingsStore';
import { formatDayInline, useFormatTime, useNow } from '../store/timeHelpers';
import { MINUTE_MS } from '@subby/shared';
import { Button, ErrorText, Lead, LinkButton, ScreenTitle, Toggle } from './ui';
import { PassphraseFields, usePassphrase } from './PassphraseFields';
import { SubSpinner } from './brand/loaders';

/** A small line under the switch; amber when it needs looking at. */
function Note({ warn = false, className = '', children }: { warn?: boolean; className?: string; children: React.ReactNode }) {
  return <Text className={`text-xs mt-2 leading-4 ${warn ? 'text-amber-soft' : 'text-ink-faint'} ${className}`}>{children}</Text>;
}

/** "today at 14:02" style, as the backup's own "Made … at …". */
function useWhen() {
  const formatTime = useFormatTime();
  return (at: number) => ({ day: formatDayInline(at), time: formatTime(at) });
}

/**
 * Backup screen: automatic backups (features/autoBackup). On or off, the passphrase (added, changed or gone), when
 * the last one was made, and on Android whether Google's backup is taking it.
 */
export function AutoBackupCard() {
  const auto = useSettingsStore((s) => s.autoBackup);
  const on = auto?.on ?? false;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const passphrase = usePassphrase();
  const when = useWhen();
  const deriving = useAutoBackupSetup((s) => s.progress);
  // While a key is being derived (onboarding started it, or a change here), there's no key yet: not "paused".
  const needsKey = deriving === null && autoBackupNeedsKey(auto);

  const work = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
      setEditing(false);
      passphrase.setPassphrase('');
      passphrase.setConfirm('');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const setUp = (withPassphrase: boolean) => work(() => setUpAutoBackup(withPassphrase ? passphrase.passphrase : null));
  // The passphrase fields: turning on, adding or changing it, or after a restore onto a phone without the key.
  const asking = editing || needsKey;

  return (
    <View className="mb-10">
      <ScreenTitle>{t('autoBackup.title')}</ScreenTitle>
      <Lead className="mt-2">{t(Platform.OS === 'ios' ? 'autoBackup.leadIos' : 'autoBackup.leadAndroid')}</Lead>

      <View className="bg-surface rounded-2xl border border-line px-4 py-3 mt-4">
        <View className="flex-row items-center">
          <Text className="flex-1 text-ink">{t('autoBackup.toggle')}</Text>
          {busy ? <SubSpinner /> : null}
          <Toggle
            accessibilityLabel={t('autoBackup.toggle')}
            value={on || editing}
            disabled={busy}
            onValueChange={(v) => {
              if (v) setEditing(true);
              else if (on) void work(turnOffAutoBackup);
              else setEditing(false);
            }}
          />
        </View>
        {on && !needsKey ? <Status /> : null}
      </View>

      {deriving !== null ? <Note className="ml-1">{t('autoBackup.deriving', { percent: Math.round(deriving * 100) })}</Note> : null}
      {needsKey ? <Note warn className="ml-1">{t('autoBackup.needsKey')}</Note> : null}

      {asking ? (
        <>
          <PassphraseFields state={passphrase} label={t('backup.passphrase')} emptyHint={t('autoBackup.passphraseHint')} />
          <Button label={t(on ? 'autoBackup.savePassphrase' : 'autoBackup.turnOnWith')} onPress={() => setUp(true)} disabled={busy || !passphrase.valid} />
          <LinkButton label={t('autoBackup.withoutPassphrase')} onPress={() => setUp(false)} disabled={busy} />
        </>
      ) : on ? (
        <>
          <Button label={t('autoBackup.backUpNow')} variant="ghost" onPress={() => work(() => runAutoBackup({ force: true }))} disabled={busy} />
          <LinkButton label={t(auto?.encrypted ? 'autoBackup.changePassphrase' : 'autoBackup.addPassphrase')} onPress={() => setEditing(true)} disabled={busy} />
        </>
      ) : null}
      {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}
      {on && !asking && auto ? <GoogleStatus since={auto.since} when={when} /> : null}
    </View>
  );
}

function Status() {
  const auto = useSettingsStore((s) => s.autoBackup)!;
  const when = useWhen();
  return (
    <>
      <Note>{auto.lastAt ? t('autoBackup.last', when(auto.lastAt)) : t('autoBackup.none')}</Note>
      <Note warn={!auto.encrypted}>{t(auto.encrypted ? 'autoBackup.encrypted' : 'autoBackup.plain')}</Note>
      {auto.photosLeftOut ? <Note warn>{t('autoBackup.photosLeftOut')}</Note> : null}
    </>
  );
}

/** Android: what our backup agent saw of Google's backups. iOS can't tell about iCloud's, so nothing there. */
function GoogleStatus({ since, when }: { since: number; when: (at: number) => { day: string; time: string } }) {
  const now = useNow(MINUTE_MS);
  if (!googleBackup) return null;
  let health;
  try {
    health = googleBackupHealth(googleBackup.status(), since, now);
  } catch {
    return null;
  }
  const text =
    health.kind === 'ok'
      ? t('autoBackup.googleLast', when(health.at))
      : health.kind === 'waiting'
        ? t('autoBackup.googleWaiting')
        : health.kind === 'tooBig'
          ? t('autoBackup.googleTooBig')
          : health.at
            ? t('autoBackup.googleOff', when(health.at))
            : t('autoBackup.googleNever');
  const warn = health.kind === 'off' || health.kind === 'tooBig';
  return (
    <>
      <Note warn={warn} className="ml-1 mt-3">{text}</Note>
      {health.kind === 'off' ? <Button label={t('autoBackup.googleSettings')} variant="ghost" onPress={() => googleBackup?.openBackupSettings()} /> : null}
    </>
  );
}
