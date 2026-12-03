import { t } from '@subby/shared/i18n';
import { formatLength, formatWeight, type Measure } from '@subby/shared';
import React, { useEffect, useState } from 'react';
import { BackHandler, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { sexOptions } from '../components/ChildForm';
import DateTimeField from '../components/DateTimeField';
import PhotoMenu from '../components/PhotoMenu';
import { MeasureField } from '../components/editors';
import { Button, Chip, FieldLabel, Lead, LinkButton, Segmented, TextField } from '../components/ui';
import { BrandHeading } from '../components/brand/Sub';
import { SeaScene, useKeyboardOpen, type SeaStep } from '../components/onboarding/SeaScene';
import { PassphraseFields, usePassphrase } from '../components/PassphraseFields';
import { Clock, Lock, QrCode } from '../components/icons';
import { useChildStore, type ChildInput } from '../store/useChildStore';
import { useLogStore } from '../store/useLogStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { formatDayInline, fromIsoDate, toIsoDate, useFormatTime } from '../store/timeHelpers';
import { findAutoBackup, runAutoBackup, setUpAutoBackup } from '../features/autoBackup';
import { afterOnboarding } from '../features/afterOnboarding';
import { errorMessage } from '../features/errorMessage';
import { useStorePrice } from '../features/sync/access';
import { colors } from '../theme/colors';

type Birth = { weightG?: number; heightCm?: number; headCm?: number };
type BirthKey = keyof Birth;
const birthFields = (): { key: BirthKey; measure: Measure; label: string }[] => [
  { key: 'weightG', measure: 'weight', label: t('growth.weight') },
  { key: 'heightCm', measure: 'length', label: t('growth.length') },
  { key: 'headCm', measure: 'length', label: t('growth.head') },
];

/**
 * First run (direction B, "Below the surface"): the first child, then automatic backups (with a passphrase or not),
 * then sync for a partner (or not now), under a sea panel where the sub dives a little deeper each step. The child is
 * added only at the end: once one exists, the route guard switches to the tabs. Birth measurements, if given, become
 * the first growth entry, dated the birth date.
 */
export default function Onboarding() {
  const insets = useSafeAreaInsets();
  const [step, setStep] = useState<SeaStep>(0);
  const [child, setChild] = useState<ChildInput>({ name: '', birthDate: toIsoDate(Date.now()), sex: null, photoUri: null });
  const [birth, setBirth] = useState<Birth>({});
  const [menu, setMenu] = useState(false);
  const typing = useKeyboardOpen();

  // Android's back goes back a step, not out of the app.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (step === 0) return false;
      setStep((s) => (s - 1) as SeaStep);
      return true;
    });
    return () => sub.remove();
  }, [step]);

  return (
    <View className="flex-1 bg-ground">
      <SeaScene step={step} photoUri={child.photoUri} onPorthole={step === 0 ? () => setMenu(true) : undefined} compact={typing} />
      <PhotoMenu
        visible={menu}
        hasPhoto={child.photoUri !== null}
        onClose={() => setMenu(false)}
        onChange={(photoUri) => setChild((c) => ({ ...c, photoUri }))}
      />
      <ScrollView automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 20, paddingTop: 4, paddingBottom: insets.bottom + 16 }}>
        {step === 0 ? <FirstChild child={child} onChange={setChild} birth={birth} onBirth={setBirth} onNext={() => setStep(1)} /> : null}
        {step === 1 ? <KeepSafe name={child.name} onNext={() => setStep(2)} /> : null}
        {step === 2 ? <Share child={child} birth={birth} /> : null}
      </ScrollView>
    </View>
  );
}

function FirstChild({
  child,
  onChange,
  birth,
  onBirth,
  onNext,
}: {
  child: ChildInput;
  onChange: (c: ChildInput) => void;
  birth: Birth;
  onBirth: (b: Birth) => void;
  onNext: () => void;
}) {
  const units = useSettingsStore((s) => s.units);
  const [editing, setEditing] = useState<BirthKey | null>(null);
  const fields = birthFields();
  const shown = (key: BirthKey) => {
    const v = birth[key];
    if (v === undefined) return null;
    return key === 'weightG' ? formatWeight(v, units) : formatLength(v, units);
  };
  const open = fields.find((f) => f.key === editing);

  return (
    <View className="flex-1">
      <FoundBackup />
      <BrandHeading>{t('onboarding.childTitle')}</BrandHeading>
      <Lead className="mt-1">{t('onboarding.childLead')}</Lead>

      <FieldLabel>{t('childForm.name')}</FieldLabel>
      <TextField
        value={child.name}
        onChangeText={(name) => onChange({ ...child, name })}
        accessibilityLabel={t('childForm.name')}
        placeholder={t('childForm.namePlaceholder')}
      />

      <FieldLabel>{t('childForm.birthDate')}</FieldLabel>
      <DateTimeField
        mode="date"
        title={t('childForm.birthDate')}
        value={fromIsoDate(child.birthDate)}
        maximumDate={new Date()}
        onChange={(ms) => onChange({ ...child, birthDate: toIsoDate(ms) })}
      />

      <FieldLabel>{t('childForm.sex')}</FieldLabel>
      <Segmented options={sexOptions()} value={child.sex} onChange={(sex) => onChange({ ...child, sex })} />

      <View className="flex-row items-center justify-between mt-4 mb-2">
        <Text className="text-xs text-ink-muted font-medium">{t('onboarding.atBirth')}</Text>
        <UnitSwitch />
      </View>
      <View className="flex-row flex-wrap gap-2">
        {fields.map((f) => {
          const value = shown(f.key);
          return (
            <Chip
              key={f.key}
              label={value ?? `+ ${f.label}`}
              selected={editing === f.key || value !== null}
              onPress={() => setEditing(editing === f.key ? null : f.key)}
              accessibilityLabel={value ? `${f.label}: ${value}` : f.label}
            />
          );
        })}
      </View>
      {open ? (
        <View className="mt-3">
          <MeasureField measure={open.measure} value={birth[open.key]} onChange={(v) => onBirth({ ...birth, [open.key]: v })} accessibilityLabel={open.label} />
        </View>
      ) : null}

      <View className="flex-1" />
      <Button label={t('onboarding.next')} onPress={onNext} disabled={child.name.trim().length === 0} />
      <Text className="text-ink-faint text-center text-sm mt-5">{t('onboarding.already')}</Text>
      <View className="flex-row flex-wrap justify-center">
        <LinkButton label={t('onboarding.join')} onPress={() => router.push('/sync/join')} />
        <Text className="text-ink-ghost self-center mx-2">·</Text>
        <LinkButton label={t('onboarding.restore')} onPress={() => router.push('/backup')} />
        <Text className="text-ink-ghost self-center mx-2">·</Text>
        <LinkButton label={t('onboarding.import')} onPress={() => router.push('/import/babybuddy')} />
      </View>
    </View>
  );
}

/** Metric or imperial, right where the measurements go (the phone's region picked it; Settings has it too). */
function UnitSwitch() {
  const units = useSettingsStore((s) => s.units);
  const set = useSettingsStore((s) => s.set);
  const option = (value: 'metric' | 'imperial', label: string) => {
    const on = units === value;
    return (
      <Pressable
        onPress={() => void set('units', value)}
        accessibilityRole="radio"
        accessibilityState={{ selected: on }}
        accessibilityLabel={t(value === 'metric' ? 'settings.metric' : 'settings.imperial')}
        hitSlop={6}
        className={`px-3 py-1 rounded-full ${on ? 'bg-violet/20' : ''}`}
      >
        <Text className={`text-xs ${on ? 'text-violet-faint font-semibold' : 'text-ink-muted'}`}>{label}</Text>
      </Pressable>
    );
  };
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={t('settings.units')} className="flex-row bg-surface border border-line rounded-full p-0.5">
      {option('metric', t('onboarding.unitsMetric'))}
      {option('imperial', t('onboarding.unitsImperial'))}
    </View>
  );
}

/** An automatic backup the phone's own backup brought back to this fresh install: offered first. */
function FoundBackup() {
  const formatTime = useFormatTime();
  const [found] = useState(findAutoBackup);
  if (!found) return null;
  return (
    <View className="rounded-2xl px-4 py-4 mb-5 border bg-violet/10 border-violet/40">
      <Text className="text-ink text-base font-semibold">{t('onboarding.foundTitle')}</Text>
      <Text className="text-ink-soft text-[15px] leading-[22px] mt-1">
        {found.at ? t('onboarding.foundBody', { day: formatDayInline(found.at), time: formatTime(found.at) }) : t('onboarding.foundBodyNoDate')}
      </Text>
      <Button label={t('onboarding.foundRestore')} onPress={() => router.push('/backup?auto=1')} />
    </View>
  );
}

/** Step 2: automatic backups, with a passphrase or not. The key is derived in the background (it takes a while). */
function KeepSafe({ name, onNext }: { name: string; onNext: () => void }) {
  const passphrase = usePassphrase();
  const choose = (withPassphrase: boolean) => {
    void setUpAutoBackup(withPassphrase ? passphrase.passphrase : null).catch(() => {});
    onNext();
  };
  return (
    <View className="flex-1">
      <BrandHeading>{name.trim() ? t('onboarding.safeTitle', { name: name.trim() }) : t('onboarding.safeTitleNoName')}</BrandHeading>
      <Lead className="mt-1">{t(Platform.OS === 'ios' ? 'onboarding.safeLeadIos' : 'onboarding.safeLeadAndroid')}</Lead>
      <PassphraseFields state={passphrase} label={t('backup.passphrase')} emptyHint={t('autoBackup.passphraseHint')} />
      <View className="flex-1" />
      <Button label={t('onboarding.safeOn')} onPress={() => choose(true)} disabled={!passphrase.valid} />
      <LinkButton label={t('onboarding.safeSkip')} onPress={() => choose(false)} />
    </View>
  );
}

function Tile({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <View className="flex-1 bg-surface border border-line rounded-2xl px-3 py-3">
      {icon}
      <Text className="text-ink-light text-[13px] leading-[17px] mt-2">{label}</Text>
    </View>
  );
}

/** Step 3: sync for a partner, or not now. Adds the child, which ends onboarding (the guard swaps to the tabs). */
function Share({ child, birth }: { child: ChildInput; birth: Birth }) {
  const addChild = useChildStore((s) => s.addChild);
  const setSetting = useSettingsStore((s) => s.set);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const price = useStorePrice('family');

  const finish = async (thenSync: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (thenSync) afterOnboarding.openSync = true;
      const added = await addChild({ ...child, name: child.name.trim() });
      await setSetting('activeChildId', added.id);
      if (birth.weightG !== undefined || birth.heightCm !== undefined || birth.headCm !== undefined) {
        // The first growth entry, on the birth date: the growth chart starts there.
        await useLogStore.getState().loadLogs(added.id);
        await useLogStore.getState().addLog({ type: 'growth', ...birth }, { startedAt: fromIsoDate(child.birthDate) });
      }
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
    <View className="flex-1">
      <BrandHeading>{t('onboarding.sharing')}</BrandHeading>
      <Lead className="mt-1">{t('onboarding.shareBody')}</Lead>
      <View className="flex-row gap-2 mt-5">
        <Tile icon={<Lock size={18} color={colors.tealSoft} />} label={t('onboarding.tileE2e')} />
        <Tile icon={<QrCode size={18} color={colors.tealSoft} />} label={t('onboarding.tileQr')} />
        <Tile icon={<Clock size={18} color={colors.tealSoft} />} label={price ? t('onboarding.tileTrialPrice', { price }) : t('onboarding.tileTrial')} />
      </View>
      <Text className="text-ink-faint text-xs mt-3">{t('onboarding.ownServerFree')}</Text>
      <View className="flex-1" />
      <Button label={t('onboarding.setUpSync')} onPress={() => void finish(true)} disabled={busy} />
      <LinkButton label={t('onboarding.notNow')} onPress={() => void finish(false)} disabled={busy} busy={busy} />
      {error ? <Text className="text-red-soft text-sm mt-3">{error}</Text> : null}
    </View>
  );
}
