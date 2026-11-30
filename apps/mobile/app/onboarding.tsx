import { t } from '@subby/shared/i18n';
import React, { useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import ChildForm from '../components/ChildForm';
import { Button, LinkButton, Lead, LoaderBlock } from '../components/ui';
import { SubLoader } from '../components/brand/loaders';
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
 * First run: the first child, then keeping the log safe (automatic backups, with a passphrase or not, and setting
 * up sync for a partner). The child is added only at the end: once one exists, the route guard switches to the tabs.
 */
export default function Onboarding() {
  const insets = useSafeAreaInsets();
  const [child, setChild] = useState<ChildInput | null>(null);

  return (
    <ScreenScroll
      contentContainerStyle={{ paddingTop: insets.top + 32, paddingHorizontal: 16, paddingBottom: 40 }}
      keyboardShouldPersistTaps="handled"
    >
      <SubTile size={64} />
      {/* Hidden, not unmounted, while on the next step: Back finds the form as it was left. */}
      <View style={{ display: child ? 'none' : 'flex' }}>
        <FirstChild onNext={setChild} />
      </View>
      {child ? <KeepSafe child={child} onBack={() => setChild(null)} /> : null}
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

function KeepSafe({ child, onBack }: { child: ChildInput; onBack: () => void }) {
  const addChild = useChildStore((s) => s.addChild);
  const setSetting = useSettingsStore((s) => s.set);
  const passphrase = usePassphrase();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const finish = async (withPassphrase: boolean, thenSync = false) => {
    setBusy(true);
    setError(null);
    try {
      await setUpAutoBackup(withPassphrase ? passphrase.passphrase : null);
      if (thenSync) afterOnboarding.openSync = true;
      const added = await addChild(child);
      await setSetting('activeChildId', added.id);
      // The guard swaps to the tabs now; the first real backup (with the child) runs on.
      void runAutoBackup({ force: true }).catch(() => {});
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  if (busy) return <LoaderBlock loader={<SubLoader />} label={t('onboarding.settingUp')} />;
  return (
    <>
      <Text accessibilityRole="header" className="text-3xl font-bold text-ink mt-4">
        {child.name ? t('onboarding.safeTitle', { name: child.name }) : t('onboarding.safeTitleNoName')}
      </Text>
      <Lead className="mt-2">{t(Platform.OS === 'ios' ? 'onboarding.safeLeadIos' : 'onboarding.safeLeadAndroid')}</Lead>
      <PassphraseFields state={passphrase} label={t('backup.passphrase')} emptyHint={t('autoBackup.passphraseHint')} />
      <Button label={t('onboarding.safeOn')} onPress={() => void finish(true)} disabled={!passphrase.valid} />
      <LinkButton label={t('onboarding.safeSkip')} onPress={() => void finish(false)} />
      {error ? <Text className="text-red-soft text-sm mt-3">{error}</Text> : null}

      <Text className="text-ink-faint text-center mt-8">{t('onboarding.sharing')}</Text>
      <Button
        label={t('onboarding.setUpSync')}
        variant="ghost"
        onPress={() => void finish(passphrase.valid, true)}
        disabled={!passphrase.ready}
      />
      <LinkButton label={t('common.back')} onPress={onBack} />
    </>
  );
}
