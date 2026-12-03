import { t } from '@subby/shared/i18n';
import { MINUTE_MS } from '@subby/shared';
import { errorMessage } from '../../features/errorMessage';
import React, { useCallback, useEffect, useState } from 'react';
import { Share, Text, View, useWindowDimensions } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import type { InviteResponse } from '@subby/shared/sync';
import { approveClaim, claimCode, createInvite, inviteStatus, type Invite } from '../../features/sync/family';
import QrCode from '../../components/QrCode';
import { Button, ErrorText, Lead, ScreenTitle, LoaderBlock } from '../../components/ui';
import { useNow } from '../../store/timeHelpers';
import { PeriscopeLoader } from '../../components/brand/loaders';
import { usePoll } from '../../features/usePoll';
import { ScreenScroll } from '../../components/ScreenScroll';
import { AddDeviceNote, AccessCard, FamilyFullNote, familyIsFull } from '../../components/SyncAccess';
import { useAccessStore } from '../../features/sync/access';
import { isHttpError } from '../../features/sync/api';

type Claimant = NonNullable<InviteResponse['claimant']>;
type Step =
  | { kind: 'loading' }
  | { kind: 'showing'; invite: Invite }
  | { kind: 'confirm'; invite: Invite; claimant: Claimant; code: string }
  | { kind: 'approving' }
  | { kind: 'done'; deviceId: string }
  /** The family has as many devices as it may (hosted, past the trial): nothing to add until there's room. */
  | { kind: 'full' }
  /** `retry`: the approval failed partway; trying again finishes it for the same device (a new code would orphan it). */
  | { kind: 'error'; message: string; retry?: Claimant };

const POLL_MS = 2000;
/** Where the shared code tells the other person to get the app (the homepage has the store links). */
const SITE_URL = 'https://subby.baby'; // i18n-ignore

/** The device already in the family: shows a one-time QR code, then the code to compare, then adds the device. */
export default function AddPhoneScreen() {
  const { width } = useWindowDimensions();
  const [step, setStep] = useState<Step>({ kind: 'loading' });
  // Right after setting up sync: this is its next step, and the recovery key comes after it (`sync/recovery`).
  const afterSetup = useLocalSearchParams<{ after?: string }>().after === 'setup';
  const next = () => (afterSetup ? router.replace({ pathname: '/sync/recovery', params: { after: 'setup' } }) : router.back());
  const now = useNow(1000);
  const start = useCallback(() => {
    if (familyIsFull(useAccessStore.getState().entitlement)) return setStep({ kind: 'full' });
    setStep({ kind: 'loading' });
    createInvite()
      .then((invite) => setStep({ kind: 'showing', invite }))
      .catch((e: unknown) => setStep({ kind: 'error', message: errorMessage(e) }));
  }, []);

  useEffect(() => {
    start();
  }, [start]);

  // Wait for the new device to scan the code and send its keys.
  const showing = step.kind === 'showing' ? step.invite : null;
  usePoll(
    showing !== null,
    POLL_MS,
    async () => {
      if (!showing) return true;
      const res = await inviteStatus(showing.inviteId);
      if (res.status !== 'claimed' || !res.claimant) return;
      setStep({ kind: 'confirm', invite: showing, claimant: res.claimant, code: claimCode(showing, res.claimant) });
      return true;
    },
    (e) => {
      // Sending the code means leaving the app, which drops the connection: the code must stay good.
      if (isHttpError(e, 0)) return true;
      setStep({ kind: 'error', message: errorMessage(e) });
    },
    showing,
  );

  const approve = async (claimant: Claimant) => {
    setStep({ kind: 'approving' });
    try {
      await approveClaim(claimant);
      setStep({ kind: 'done', deviceId: claimant.deviceId });
    } catch (e) {
      // The family filled up since the code was made (another device joined, or the limit went down).
      if (isHttpError(e, 409) && e.body?.familyFull) return setStep({ kind: 'full' });
      setStep({ kind: 'error', message: errorMessage(e), retry: claimant });
    }
  };

  const size = Math.min(width - 64, 320);

  return (
    <ScreenScroll>
      {step.kind === 'loading' || step.kind === 'approving' ? (
        <LoaderBlock loader={<PeriscopeLoader />} label={t(step.kind === 'approving' ? 'add.adding' : 'add.creating')} />
      ) : null}

      {step.kind === 'showing' ? (
        <>
          {afterSetup ? <Text className="text-green-soft text-sm font-semibold mb-2">{t('add.syncOn')}</Text> : null}
          <ScreenTitle>{t('add.scanThis')}</ScreenTitle>
          <Lead className="mt-2">
            {t('add.howTo')}
          </Lead>
          <View className="items-center mt-6">
            <View className="rounded-2xl overflow-hidden">
              <QrCode value={step.invite.code} size={size} />
            </View>
            <Text className="text-ink-muted text-sm mt-4">
              {now < step.invite.expiresAt
                ? t('add.worksFor', { count: Math.ceil((step.invite.expiresAt - now) / MINUTE_MS) })
                : t('add.expired')}
            </Text>
          </View>
          {now >= step.invite.expiresAt ? <Button label={t('add.newCode')} onPress={start} /> : null}
          <AddDeviceNote />
          <Button
            label={t('add.send')}
            variant="ghost"
            onPress={() => Share.share({ message: t('add.shareMessage', { url: SITE_URL, code: step.invite.code }) })}
          />
          <Text className="text-ink-faint text-xs text-center mt-2">{t('add.sendNote')}</Text>
          {afterSetup ? <Button label={t('common.later')} variant="ghost" onPress={next} /> : null}
        </>
      ) : null}

      {step.kind === 'confirm' ? (
        <>
          <ScreenTitle>{t('add.sameCode')}</ScreenTitle>
          <Text
            accessibilityLabel={step.code.split('').join(' ')}
            numberOfLines={1}
            adjustsFontSizeToFit
            className="text-ink text-[44px] font-bold text-center tracking-[6px] mt-8"
          >
            {step.code.slice(0, 3)} {step.code.slice(3)}
          </Text>
          <Text className="text-ink-soft text-[15px] leading-[22px] mt-6">
            {t('add.onlyIfSame')}
          </Text>
          <Button label={t('add.approve')} onPress={() => approve(step.claimant)} />
          <Button label={t('add.different')} variant="ghost" onPress={() => router.back()} />
        </>
      ) : null}

      {step.kind === 'done' ? (
        <>
          <ScreenTitle className="mt-4">{t('add.added')}</ScreenTitle>
          <Lead className="mt-2">{t('add.addedText')}</Lead>
          <Button label={t('common.done')} onPress={next} />
        </>
      ) : null}

      {step.kind === 'full' ? (
        <>
          <ScreenTitle className="mt-4">{t('add.fullTitle')}</ScreenTitle>
          <FamilyFullNote />
          <AccessCard />
          <Button label={t('common.back')} variant="ghost" onPress={() => router.back()} />
        </>
      ) : null}

      {step.kind === 'error' ? (
        <>
          <ScreenTitle className="mt-4">{t('add.wrong')}</ScreenTitle>
          <ErrorText className="mt-2">{step.message}</ErrorText>
          {step.retry ? (
            <Button label={t('add.retryAdd')} onPress={() => approve(step.retry!)} />
          ) : (
            <Button label={t('common.retry')} onPress={start} />
          )}
        </>
      ) : null}
    </ScreenScroll>
  );
}
