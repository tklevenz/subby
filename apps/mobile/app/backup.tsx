import { formatNumber, t } from '@subby/shared/i18n';
import { errorMessage } from '../features/errorMessage';
import React, { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import type { BackupContents, RestorePlan } from '@subby/shared/domain/backup';
import { openBackupFile, pickBackup, previewRestore, restoreBackup, saveBackup, savesToDownloads, unlockBackup } from '../features/backup';
import { findAutoBackup, setUpAutoBackup } from '../features/autoBackup';
import { AutoBackupCard } from '../components/AutoBackupCard';
import { Button, FieldLabel, TextField, ErrorText, Hint, Lead, ScreenTitle, LoaderBlock, Toggle } from '../components/ui';
import { formatDayInline, useFormatTime } from '../store/timeHelpers';
import { SubLoader, SubProgress } from '../components/brand/loaders';
import { ScreenScroll } from '../components/ScreenScroll';
import { PassphraseFields, usePassphrase } from '../components/PassphraseFields';
import { useChildStore } from '../store/useChildStore';
import { useSettingsStore } from '../store/useSettingsStore';

// Lets React draw the busy screen first: making, reading and restoring a backup start with synchronous work
// (zip, SQLite transaction) that would otherwise hold the JS thread before the loader ever shows.
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

type Step =
  | { kind: 'home' }
  | { kind: 'locked'; bytes: Uint8Array; name: string }
  | { kind: 'preview'; contents: BackupContents; plan: RestorePlan; name: string; revive: boolean }
  | { kind: 'done'; message: string };

/**
 * Backup and restore: everything on this phone (children, entries, photos) as one file, optionally encrypted
 * with a passphrase. Restoring merges by entry, newest edit wins, so it never overwrites newer data.
 */
export default function BackupScreen() {
  const [step, setStep] = useState<Step>({ kind: 'home' });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Passphrase key derivation takes a moment on a phone; scrypt reports how far it is.
  const [progress, setProgress] = useState(0);
  // A fresh install (or a phone without children) has nothing to back up: only Restore is offered.
  const hasData = useChildStore((s) => s.children.length > 0);
  // `?auto=1` (onboarding, a fresh install): the automatic backup the phone's backup brought back, opened directly.
  // Restoring it turns automatic backups on again with the same passphrase (the settings didn't come back).
  const { auto } = useLocalSearchParams<{ auto?: string }>();
  const fromAuto = useRef<{ passphrase: string | null } | null>(null);

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setProgress(0);
    setError(null);
    setNotice(null);
    try {
      await nextFrame();
      await work();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const open = async (contents: BackupContents, name: string) =>
    setStep({ kind: 'preview', contents, plan: await previewRestore(contents), name, revive: false });

  const choose = (pick: typeof pickBackup = pickBackup) =>
    run(t('backup.reading'), async () => {
      const picked = await pick();
      if (!picked) return;
      if (picked.kind === 'locked') setStep({ kind: 'locked', bytes: picked.bytes, name: picked.name });
      else await open(picked.contents, picked.name);
    });

  useEffect(() => {
    if (auto !== '1') return;
    const found = findAutoBackup();
    if (!found) return;
    fromAuto.current = { passphrase: null };
    void choose(() => openBackupFile(found.file));
    // Once, when opened that way.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto]);

  return (
    <ScreenScroll keyboardShouldPersistTaps="handled">
      {busy ? <Busy label={busy} progress={progress} /> : null}

      {!busy && step.kind === 'home' ? (
        <>
          {hasData ? (
            <>
              <AutoBackupCard />
              <BackUp run={run} onProgress={setProgress} onDone={setNotice} />
              {notice ? <Text className="text-green-soft text-sm mt-3">{notice}</Text> : null}
            </>
          ) : null}

          <ScreenTitle className={hasData ? 'mt-10' : ''}>{t('backup.restoreTitle')}</ScreenTitle>
          <Lead className="mt-2">
            {hasData
              ? t('backup.restoreMerge')
              : t('backup.restoreFresh')}
          </Lead>
          <Button label={t('backup.choose')} variant={hasData ? 'ghost' : 'primary'} onPress={() => choose()} />
          {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}
        </>
      ) : null}

      {!busy && step.kind === 'locked' ? (
        <Unlock
          name={step.name}
          error={error}
          onCancel={() => {
            setError(null);
            setStep({ kind: 'home' });
          }}
          onUnlock={(passphrase) =>
            run(t('backup.unlocking'), async () => {
              const contents = await unlockBackup(step.bytes, passphrase, setProgress);
              if (fromAuto.current) fromAuto.current.passphrase = passphrase;
              await open(contents, step.name);
            })
          }
        />
      ) : null}

      {!busy && step.kind === 'preview' ? (
        <Preview
          step={step}
          error={error}
          onCancel={() => setStep({ kind: 'home' })}
          onRevive={(revive) => setStep({ ...step, revive })}
          onRestore={() =>
            run(t('backup.restoring'), async () => {
              const r = await restoreBackup(step.contents, step.plan, step.revive);
              if (fromAuto.current) await setUpAutoBackup(fromAuto.current.passphrase).catch(() => {});
              setStep({
                kind: 'done',
                message: restoredMessage(r),
              });
            })
          }
        />
      ) : null}

      {!busy && step.kind === 'done' ? (
        <>
          <ScreenTitle className="mt-4">{t('backup.complete')}</ScreenTitle>
          <Lead className="mt-2">{step.message}</Lead>
          <Button label={t('common.done')} onPress={() => router.replace('/')} />
        </>
      ) : null}
    </ScreenScroll>
  );
}

const count = (n: number, what: 'children' | 'entries' | 'photos' | 'deletions' | 'items') => t(`count.${what}`, { count: n });

function restoredMessage(r: { children: number; logs: number; photos: number; deletions: number }) {
  const what = { children: count(r.children, 'children'), entries: count(r.logs, 'entries'), photos: count(r.photos, 'photos') };
  const text = t(r.photos ? 'backup.restoredPhotos' : 'backup.restored', what);
  return r.deletions ? t('backup.deletionsApplied', { text, deletions: count(r.deletions, 'deletions') }) : text;
}

function BackUp({
  run,
  onProgress,
  onDone,
}: {
  run: (label: string, work: () => Promise<void>) => Promise<void>;
  onProgress: (p: number) => void;
  onDone: (message: string) => void;
}) {
  const state = usePassphrase();
  const { passphrase, ready } = state;

  const backUp = () =>
    run(t(passphrase ? 'backup.encrypting' : 'backup.making'), async () => {
      const r = await saveBackup(passphrase || null, onProgress);
      const made = t('backup.made', { children: count(r.children, 'children'), entries: count(r.logs, 'entries'), photos: count(r.photos, 'photos') });
      onDone(r.savedAs ? t('backup.savedAs', { text: made, name: r.savedAs }) : made);
    });

  return (
    <>
      <ScreenTitle>{t('backup.backUp')}</ScreenTitle>
      <Lead className="mt-2">
        {t('backup.lead')}{' '}
        {t(savesToDownloads ? 'backup.whereDownloads' : 'backup.whereFiles')}
      </Lead>

      <PassphraseFields state={state} label={t('backup.passphraseOptional')} placeholder={t('backup.encryptPlaceholder')} emptyHint={t('backup.noPassphrase')} />

      <Button label={t(savesToDownloads ? 'backup.saveDownloads' : 'backup.save')} onPress={backUp} disabled={!ready} />
    </>
  );
}

function Unlock({
  name,
  error,
  onCancel,
  onUnlock,
}: {
  name: string;
  error: string | null;
  onCancel: () => void;
  onUnlock: (passphrase: string) => void;
}) {
  const [passphrase, setPassphrase] = useState('');
  return (
    <>
      <ScreenTitle>{t('backup.encrypted')}</ScreenTitle>
      <Lead className="mt-2">{name}</Lead>
      <FieldLabel>{t('backup.passphrase')}</FieldLabel>
      <TextField value={passphrase} onChangeText={setPassphrase} accessibilityLabel={t('backup.passphrase')} secureTextEntry autoCapitalize="none" autoCorrect={false} autoFocus />
      {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}
      <Button label={t('backup.unlock')} onPress={() => onUnlock(passphrase)} disabled={!passphrase} />
      <Button label={t('common.cancel')} variant="ghost" onPress={onCancel} />
    </>
  );
}

function Preview({
  step,
  error,
  onCancel,
  onRestore,
  onRevive,
}: {
  step: Extract<Step, { kind: 'preview' }>;
  error: string | null;
  onCancel: () => void;
  onRestore: () => void;
  onRevive: (revive: boolean) => void;
}) {
  const formatTime = useFormatTime();
  const { backup, photos, invalid } = step.contents;
  const { plan } = step;
  const revivable = plan.revive.children.length + plan.revive.logs.length;
  const changes = plan.children.length + plan.logs.length + plan.deletions.length + (step.revive ? revivable : 0);
  const syncing = useSettingsStore((s) => s.sync !== null);
  return (
    <>
      <ScreenTitle>{t('backup.restoreThis')}</ScreenTitle>
      <Lead className="mt-2">
        {t('backup.madeAt', {
          day: formatDayInline(backup.createdAt),
          time: formatTime(backup.createdAt),
          children: count(backup.children.length, 'children'),
          entries: count(backup.logs.length, 'entries'),
          photos: count(photos.size, 'photos'),
        })}
      </Lead>

      <View className="bg-surface rounded-2xl border border-line px-4 py-3 mt-4">
        <Line label={t('backup.addChildren')} value={formatNumber(plan.children.length + (step.revive ? plan.revive.children.length : 0))} />
        <Line label={t('backup.addEntries')} value={formatNumber(plan.logs.length + (step.revive ? plan.revive.logs.length : 0))} />
        {plan.deletions.length ? <Line label={t('backup.deletions')} value={formatNumber(plan.deletions.length)} /> : null}
        <Line label={t('backup.unchanged')} value={formatNumber(plan.unchanged)} />
        {revivable ? (
          <Line
            label={t('backup.deletedHere')}
            value={[
              ...(plan.revive.children.length ? [count(plan.revive.children.length, 'children')] : []),
              ...(plan.revive.logs.length ? [count(plan.revive.logs.length, 'entries')] : []),
            ].join(', ')}
          />
        ) : null}
      </View>
      {/* Deleted since the backup: kept deleted unless asked, since with sync they'd come back on every phone. */}
      {revivable ? (
        <View className="bg-surface rounded-2xl border border-line px-4 py-3 mt-3">
          <View className="flex-row items-center">
            <Text className="flex-1 text-ink">{t('backup.bringBack')}</Text>
            <Toggle accessibilityLabel={t('backup.bringBack')} value={step.revive} onValueChange={onRevive} />
          </View>
          {syncing ? <Hint>{t('backup.bringBackSync')}</Hint> : null}
        </View>
      ) : null}
      {invalid ? (
        <Text className="text-amber-soft text-xs mt-2 ml-1">{t('backup.invalid', { items: count(invalid, 'items') })}</Text>
      ) : null}
      {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}

      {changes || revivable ? (
        <Button label={t('backup.restore')} onPress={onRestore} disabled={!changes} />
      ) : (
        <Text className="text-ink-muted mt-4">{t('backup.nothingNew')}</Text>
      )}
      <Button label={t(changes || revivable ? 'common.cancel' : 'common.back')} variant="ghost" onPress={onCancel} />
    </>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row py-1">
      <Text className="flex-1 text-ink-soft">{label}</Text>
      <Text className="text-ink font-semibold">{value}</Text>
    </View>
  );
}

function Busy({ label, progress }: { label: string; progress: number }) {
  return (
    <LoaderBlock
      loader={progress > 0 && progress < 1 ? <SubProgress progress={progress} /> : <SubLoader />}
      label={progress > 0 && progress < 1 ? t('backup.percent', { label, percent: Math.round(progress * 100) }) : label}
    />
  );
}
