import React, { useEffect } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import TabHeader from '../../components/TabHeader';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import ActiveTimers from '../../components/ActiveTimers';
import { AccessBanner } from '../../components/SyncAccess';
import { RecoveryNudge } from '../../components/RecoveryNudge';
import { ShareNudge } from '../../components/ShareNudge';
import { SyncStopped } from '../../components/SyncStopped';
import HomeTiles from '../../components/home/HomeTiles';
import { SleepConflictCard } from '../../components/home/SleepConflictCard';
import { useActiveChild } from '../../store/useActiveChild';
import { afterOnboarding } from '../../features/afterOnboarding';

export default function Dashboard() {
  const insets = useSafeAreaInsets();
  const child = useActiveChild();

  // Onboarding's "Set up sync": straight on to the Sync screen once Home is there.
  useEffect(() => {
    if (!afterOnboarding.openSync) return;
    afterOnboarding.openSync = false;
    router.push('/sync');
  }, []);

  return (
    <View className="flex-1 bg-ground" style={{ paddingTop: insets.top }}>
      <TabHeader />
      <SyncStopped />
      <AccessBanner />
      <RecoveryNudge />
      <ShareNudge />
      <SleepConflictCard />
      <ActiveTimers />
      <View className="flex-1 mt-2">{child ? <HomeTiles child={child} /> : null}</View>
    </View>
  );
}
