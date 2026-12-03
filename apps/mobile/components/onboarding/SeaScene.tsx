import { t } from '@subby/shared/i18n';
import React, { useEffect, useState } from 'react';
import { Image, Keyboard, Platform, Pressable, Text, useWindowDimensions, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle, G, Path, Rect } from 'react-native-svg';
import { photoFile } from '../../features/photos';
import { colors } from '../../theme/colors';
import { Sub, Wordmark } from '../brand/Sub';

export type SeaStep = 0 | 1 | 2;

/**
 * Onboarding's sea panel (direction B on the design canvas): the sub at the surface for the first child, resting on
 * the sea floor by the chest that keeps the log for the backup, and meeting a second sub for sharing. Each step dives
 * a little deeper. The sub bobs, bubbles rise and the seaweed sways; with reduced motion everything stands still and
 * the steps change without the dive. Its big porthole is the photo button on the first step, and shows the photo.
 *
 * Drawn on a 390 × 290 stage (the canvas's frame), scaled to the screen's width (and kept to a third of its height).
 * On short screens (iPhone SE) the stage is narrower than the panel: the water reaches past it.
 */
const STAGE_W = 390;
const STAGE_H = 290;
const DIVE_MS = 1100;
/** The sub's frame on the stage, per step: left, top. */
const SUB_AT: Record<SeaStep, [number, number]> = { 0: [100, 96], 1: [40, 100], 2: [12, 96] };
const SUB_W = 190;
const SUB_H = 138;
// The big porthole in the sub's frame (the icon's 100-unit drawing, viewBox 4 16 88 64, scaled to SUB_W).
const PORT_X = ((58 - 4) / 88) * SUB_W;
const PORT_Y = ((58 - 16) / 64) * SUB_H;
const GLASS_R = 9.5 * (SUB_W / 88);
const RING_R = 12.5 * (SUB_W / 88);
const SWAY = Easing.inOut(Easing.sin);

/** 0 → 1 on repeat (back and forth with `reverse`), still with reduced motion. */
function useLoop(duration: number, { reverse = false, delay = 0, easing = Easing.linear } = {}) {
  const v = useSharedValue(0);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (reduced) {
      cancelAnimation(v);
      v.value = 0;
      return;
    }
    v.value = 0;
    v.value = withDelay(delay, withRepeat(withTiming(1, { duration, easing }), -1, reverse));
    return () => cancelAnimation(v);
  }, [reduced, duration, reverse, delay, easing, v]);
  return v;
}

/** Follows `target` over `duration` (at once with reduced motion). */
function useTo(target: number, duration = DIVE_MS) {
  const v = useSharedValue(target);
  const reduced = useReducedMotion();
  useEffect(() => {
    v.value = reduced ? target : withTiming(target, { duration, easing: Easing.inOut(Easing.cubic) });
  }, [target, duration, reduced, v]);
  return v;
}

/** A filled wavy shape covering `from`…`to`: its line at `y`, its flat side at `edge`. */
function wave(y: number, rise: number, half: number, from: number, to: number, edge: number) {
  const start = Math.floor(from / (2 * half)) * 2 * half;
  let x = start + half;
  let d = `M${start} ${y} Q${start + half / 2} ${y - rise} ${x} ${y}`;
  while (x < to) {
    x += half;
    d += ` T${x} ${y}`;
  }
  return `${d} V${edge} H${start} Z`;
}

function Bob({ children, delay = 0, height = 6 }: { children: React.ReactNode; delay?: number; height?: number }) {
  const v = useLoop(1600, { reverse: true, delay, easing: SWAY });
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: -height * v.value }] }));
  return <Animated.View style={style}>{children}</Animated.View>;
}

function Bubble({ x, r, delay }: { x: number; r: number; delay: number }) {
  const v = useLoop(4000, { delay, easing: Easing.in(Easing.quad) });
  const reduced = useReducedMotion();
  const style = useAnimatedStyle(() => ({
    opacity: reduced ? 0.45 : interpolate(v.value, [0, 0.15, 1], [0, 0.6, 0]),
    transform: [{ translateY: reduced ? -20 : -70 * v.value }],
  }));
  return <Animated.View style={[{ position: 'absolute', left: x - r, top: -r, width: r * 2, height: r * 2, borderRadius: r, backgroundColor: colors.subBubble }, style]} />;
}

function Seaweed({ x, y, path, delay }: { x: number; y: number; path: string; delay: number }) {
  const v = useLoop(2500, { reverse: true, delay, easing: SWAY });
  const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${interpolate(v.value, [0, 1], [-4, 4])}deg` }] }));
  return (
    <Animated.View style={[{ position: 'absolute', left: x, top: y, width: 24, height: 70, transformOrigin: 'bottom' }, style]}>
      <Svg width={24} height={70} viewBox="0 0 24 70">
        <Path d={path} fill="none" stroke={colors.tealStrong} strokeWidth={4} strokeLinecap="round" opacity={0.55} />
      </Svg>
    </Animated.View>
  );
}

function Chest() {
  return (
    <Svg width={70} height={62} viewBox="0 0 70 62">
      <Rect x={0} y={16} width={70} height={46} rx={6} fill={colors.subAmber} />
      <Path d="M0 22 Q0 0 35 0 Q70 0 70 22 Z" fill={colors.subYellow} />
      <Rect x={0} y={20} width={70} height={6} fill={colors.subChestBand} />
      <Rect x={28} y={26} width={14} height={16} rx={3} fill={colors.subGlass} />
      <Circle cx={35} cy={33} r={3} fill={colors.subMoon} />
    </Svg>
  );
}

/**
 * `compact` (the keyboard is open): the panel folds down to a strip, so the fields being typed in stay in view.
 */
export function SeaScene({
  step,
  photoUri,
  onPorthole,
  compact = false,
}: {
  step: SeaStep;
  photoUri?: string | null;
  onPorthole?: () => void;
  compact?: boolean;
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const k = Math.min(width / STAGE_W, (height * 0.32) / STAGE_H);
  const panelH = STAGE_H * k + insets.top;
  // How far the panel reaches past the stage, in stage units: on each side, and up behind the status bar.
  const side = (width / k - STAGE_W) / 2;
  const up = insets.top / k;
  const panelHeight = useTo(compact ? insets.top + 28 : panelH, 250);
  const panelStyle = useAnimatedStyle(() => ({ height: panelHeight.value }));

  const worldY = useTo(step === 0 ? 0 : -STAGE_H);
  const subX = useTo(SUB_AT[step][0]);
  const subY = useTo(SUB_AT[step][1]);
  const mateX = useTo(step === 2 ? 188 : STAGE_W + side + 40, 1200);
  const chest = useTo(step === 1 ? 1 : 0, 700);

  const worldStyle = useAnimatedStyle(() => ({ transform: [{ translateY: worldY.value }] }));
  const subStyle = useAnimatedStyle(() => ({ transform: [{ translateX: subX.value }, { translateY: subY.value }] }));
  const mateStyle = useAnimatedStyle(() => ({ transform: [{ translateX: mateX.value }, { translateY: 96 }] }));
  const chestStyle = useAnimatedStyle(() => ({ opacity: chest.value }));

  return (
    <Animated.View style={[{ backgroundColor: colors.subNavy, overflow: 'hidden' }, panelStyle]}>
      <View
        style={{
          position: 'absolute',
          width: STAGE_W,
          height: STAGE_H,
          left: (width - STAGE_W) / 2,
          top: insets.top + (STAGE_H * k - STAGE_H) / 2,
          transform: [{ scale: k }],
        }}
      >
        {/* The water from the surface down to the floor; diving moves it up. */}
        <Animated.View style={[{ position: 'absolute', left: 0, top: 0, width: STAGE_W, height: STAGE_H * 2 }, worldStyle]} pointerEvents="none">
          <Svg
            width={STAGE_W + side * 2}
            height={STAGE_H * 2 + up}
            viewBox={`${-side} ${-up} ${STAGE_W + side * 2} ${STAGE_H * 2 + up}`}
            style={{ position: 'absolute', left: -side, top: -up }}
          >
            <Path d={wave(96, 10, 97.5, -side, STAGE_W + side, -up)} fill={colors.seaSurface} />
            <Circle cx={318} cy={44} r={16} fill={colors.subMoon} />
            <Circle cx={326} cy={38} r={14} fill={colors.seaSurface} />
            <Circle cx={60} cy={330} r={2} fill={colors.subBubble} opacity={0.3} />
            <Circle cx={330} cy={380} r={2.5} fill={colors.subBubble} opacity={0.25} />
            <Path d={wave(526, 12, 120, -side, STAGE_W + side, STAGE_H * 2)} fill={colors.seaFloor} />
          </Svg>
          <Seaweed x={24} y={458} path="M12 68 Q6 46 14 32 Q20 18 14 4" delay={0} />
          <Seaweed x={344} y={458} path="M12 66 Q18 50 10 36" delay={900} />
          <Animated.View style={[{ position: 'absolute', left: 250, top: 464 }, chestStyle]}>
            <Chest />
          </Animated.View>
        </Animated.View>

        {/* The second sub, for sharing: swims in from the right, facing ours. */}
        <Animated.View style={[{ position: 'absolute', left: 0, top: 0 }, mateStyle]} pointerEvents="none">
          <Bob delay={800}>
            <View style={{ transform: [{ scaleX: -1 }] }}>
              <Sub width={SUB_W} />
            </View>
          </Bob>
        </Animated.View>

        <Animated.View style={[{ position: 'absolute', left: 0, top: 0, width: SUB_W, height: SUB_H }, subStyle]}>
          <Bob>
            <View style={{ position: 'absolute', left: ((62 - 4) / 88) * SUB_W, top: 0 }} pointerEvents="none">
              <Bubble x={0} r={5} delay={0} />
              <Bubble x={9} r={3.5} delay={1300} />
              <Bubble x={-6} r={2.5} delay={2600} />
            </View>
            <Sub width={SUB_W} />
            {photoUri ? (
              <Image
                source={{ uri: photoFile(photoUri) }}
                style={{ position: 'absolute', left: PORT_X - GLASS_R, top: PORT_Y - GLASS_R, width: GLASS_R * 2, height: GLASS_R * 2, borderRadius: GLASS_R }}
              />
            ) : null}
            {onPorthole ? (
              <Pressable
                onPress={onPorthole}
                accessibilityRole="button"
                accessibilityLabel={t(photoUri ? 'childForm.changePhoto' : 'childForm.addPhoto')}
                hitSlop={8}
                style={{ position: 'absolute', left: PORT_X - RING_R, top: PORT_Y - RING_R, width: RING_R * 2, height: RING_R * 2, borderRadius: RING_R }}
              />
            ) : null}
          </Bob>
        </Animated.View>
      </View>

      {compact ? null : (
        <View style={{ position: 'absolute', left: 20, top: insets.top + 14 }} pointerEvents="none">
          <Wordmark size={22} />
        </View>
      )}
      {onPorthole && !photoUri && !compact ? (
        <Text style={{ position: 'absolute', left: 20, bottom: 30 }} className="text-violet-pale text-[13px]" pointerEvents="none">
          {t('onboarding.portholeHint')}
        </Text>
      ) : null}
      {/* A soft wave into the screen below. */}
      <Svg width={width} height={28} viewBox="0 0 390 28" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, bottom: 0 }}>
        <Path d="M0 14 Q49 2 98 14 T195 14 T293 14 T390 14 V28 H0 Z" fill={colors.ground} />
      </Svg>
    </Animated.View>
  );
}

/** Whether the on-screen keyboard is open (onboarding folds its sea panel then). */
export function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', () => setOpen(true));
    const hide = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', () => setOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return open;
}
