import { t } from '@subby/shared/i18n';
import React, { useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import ChildForm from '../components/ChildForm';
import { Button, LinkButton, Lead } from '../components/ui';
import { SubTile } from '../components/brand/Sub';
import { PassphraseFields, usePassphrase } from '../components/PassphraseFields';
import { useChildStore, type ChildInput } from '../store/useChildStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { formatDayInline, useFormatTime } from '../store/timeHelpers';
import { ScreenScroll } from '../components/ScreenScroll';
import { findAutoBackup, runAutoBackup, setUpAutoBackup } from '../features/autoBackup';
import { afterOnboarding } from '../features/afterOnboarding';
import { errorMessage } from '../features/errorMessage';

/**
 * First run: the first child, then automatic backups (with a passphrase or not), then sync for a partner (or not
 * now). The child is added only at the end: once one exists, the route guard switches to the tabs.
 */
export default function Onboarding() {
  const insets = useSafeAreaInsets();
  const [child, setChild] = useState<ChildInput | null>(null);
  const [step, setStep] = useState<'child' | 'backup' | 'share'>('child');

  return (
    <ScreenScroll
      contentContainerStyle={{ paddingTop: insets.top + 32, paddingHorizontal: 16, paddingBottom: 40 }}
      keyboardShouldPersistTaps="handled"
    >
      <SubTile size={64} />
      {/* Hidden, not unmounted, while on the next step: Back finds the form as it was left. */}
      <View style={{ display: step === 'child' ? 'flex' : 'none' }}>
        <FirstChild
          onNext={(input) => {
            setChild(input);
            setStep('backup');
          }}
        />
      </View>
      {child && step === 'backup' ? <KeepSafe child={child} onBack={() => setStep('child')} onNext={() => setStep('share')} /> : null}
      {child && step === 'share' ? <Share child={child} /> : null}
    </ScreenScroll>
  );
}

function FirstChild({ onNext }: { onNext: (input: ChildInput) => void }) {
  return (
    <>
      <Text accessibilityRole="header" className="text-3xl font-bold text-ink mt-4">
        {t('onboarding.welcome')}
      </Text>
      <Lead className="mt-2">{t('onboarding.lead')}</Lead>
      <FoundBackup />
      <ChildForm submitLabel={t('onboarding.next')} autoFocus={false} onSubmit={(input) => onNext(input)} />
      <Text className="text-ink-faint text-center mt-8">{t('onboarding.otherPhone')}</Text>
      <Button label={t('onboarding.join')} variant="ghost" onPress={() => router.push('/sync/join')} />

      <Text className="text-ink-faint text-center mt-6">{t('onboarding.babyBuddy')}</Text>
      <Button label={t('onboarding.import')} variant="ghost" onPress={() => router.push('/import/babybuddy')} />

      <Text className="text-ink-faint text-center mt-6">{t('onboarding.backup')}</Text>
      <Button label={t('onboarding.restore')} variant="ghost" onPress={() => router.push('/backup')} />
    </>
  );
}

/** An automatic backup the phone's own backup brought back to this fresh install: offered first. */
function FoundBackup() {
  const formatTime = useFormatTime();
  const [found] = useState(findAutoBackup);
  if (!found) return null;
  return (
    <View className="rounded-2xl px-4 py-4 mt-6 border bg-violet/10 border-violet/40">
      <Text className="text-ink text-base font-semibold">{t('onboarding.foundTitle')}</Text>
      <Text className="text-ink-soft text-[15px] leading-[22px] mt-1">
        {found.at ? t('onboarding.foundBody', { day: formatDayInline(found.at), time: formatTime(found.at) }) : t('onboarding.foundBodyNoDate')}
      </Text>
      <Button label={t('onboarding.foundRestore')} onPress={() => router.push('/backup?auto=1')} />
    </View>
  );
}

/** Step 2: automatic backups, with a passphrase or not. The key is derived in the background (it takes a while). */
function KeepSafe({ child, onBack, onNext }: { child: ChildInput; onBack: () => void; onNext: () => void }) {
  const passphrase = usePassphrase();
  const choose = (withPassphrase: boolean) => {
    void setUpAutoBackup(withPassphrase ? passphrase.passphrase : null).catch(() => {});
    onNext();
  };
  return (
    <>
      <Text accessibilityRole="header" className="text-3xl font-bold text-ink mt-4">
        {child.name ? t('onboarding.safeTitle', { name: child.name }) : t('onboarding.safeTitleNoName')}
      </Text>
      <Lead className="mt-2">{t(Platform.OS === 'ios' ? 'onboarding.safeLeadIos' : 'onboarding.safeLeadAndroid')}</Lead>
      <PassphraseFields state={passphrase} label={t('backup.passphrase')} emptyHint={t('autoBackup.passphraseHint')} />
      <Button label={t('onboarding.safeOn')} onPress={() => choose(true)} disabled={!passphrase.valid} />
      <LinkButton label={t('onboarding.safeSkip')} onPress={() => choose(false)} />
      <LinkButton label={t('common.back')} onPress={onBack} />
    </>
  );
}

/** Step 3: sync for a partner, or not now. Adds the child, which ends onboarding (the guard swaps to the tabs). */
function Share({ child }: { child: ChildInput }) {
  const addChild = useChildStore((s) => s.addChild);
  const setSetting = useSettingsStore((s) => s.set);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const finish = async (thenSync: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (thenSync) afterOnboarding.openSync = true;
      const added = await addChild(child);
      await setSetting('activeChildId', added.id);
      // With the child in it now (a backup set up without a passphrase is already on; one with a passphrase backs
      // up once its key is ready).
      void runAutoBackup({ force: true }).catch(() => {});
    } catch (e) {
      afterOnboarding.openSync = false;
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <>
      <Text accessibilityRole="header" className="text-3xl font-bold text-ink mt-4">
        {t('onboarding.sharing')}
      </Text>
      <Lead className="mt-2">{t('onboarding.shareLead')}</Lead>
      <Button label={t('onboarding.setUpSync')} onPress={() => void finish(true)} disabled={busy} />
      <LinkButton label={t('onboarding.notNow')} onPress={() => void finish(false)} disabled={busy} busy={busy} />
      {error ? <Text className="text-red-soft text-sm mt-3">{error}</Text> : null}
    </>
  );
}
