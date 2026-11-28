// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale, t } from '@subby/shared/i18n';

type Button = { text: string; style?: string; onPress?: () => void };
const rn = vi.hoisted(() => ({ alert: vi.fn((_title: string, _text: string, _buttons: Button[]) => {}), bottom: 34 }));
vi.mock('react-native', () => ({ Alert: { alert: rn.alert }, View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: rn.bottom, top: 0, left: 0, right: 0 }) }));
const nav = vi.hoisted(() => ({
  dispatch: vi.fn(),
  prevent: null as null | { dirty: boolean; onRemove: (e: { data: { action: object } }) => void },
}));
vi.mock('expo-router', () => ({ useNavigation: () => ({ dispatch: nav.dispatch }) }));
vi.mock('expo-router/react-navigation', () => ({
  usePreventRemove: (dirty: boolean, onRemove: (e: { data: { action: object } }) => void) => void (nav.prevent = { dirty, onRemove }),
}));
vi.mock('./ui', () => ({ FieldLabel: 'FieldLabel', LinkButton: 'LinkButton', TextField: 'TextField' }));
vi.mock('expo/fetch', () => ({ fetch: globalThis.fetch }));
vi.hoisted(() => Object.assign(globalThis, { __DEV__: false }));

const { useConfirmDiscard } = await import('./useConfirmDiscard');
const { useServerChoice } = await import('./ServerChoice');
const { useScreenBottom } = await import('./ScreenScroll');
const { OFFICIAL_SERVER } = await import('../features/sync/api');

setLocale('en');
const back = { type: 'GO_BACK' };
const leaveScreen = () => nav.prevent!.onRemove({ data: { action: back } });

beforeEach(() => {
  vi.clearAllMocks();
  nav.prevent = null;
});

// Testing Library unmounts on its own only with the runner's globals on; they're off here.
afterEach(cleanup);

describe('useConfirmDiscard', () => {
  it('guards the screen only while there are edits', () => {
    const { rerender } = renderHook(({ dirty }) => useConfirmDiscard(dirty), { initialProps: { dirty: false } });
    expect(nav.prevent?.dirty).toBe(false);
    rerender({ dirty: true });
    expect(nav.prevent?.dirty).toBe(true);
  });

  it('asks before leaving with edits: Keep stays, Discard leaves', () => {
    renderHook(() => useConfirmDiscard(true));
    leaveScreen();
    const [title, , buttons] = rn.alert.mock.calls[0]!;
    expect(title).toBe(t('discard.title'));
    expect(buttons.map((b) => b.style)).toEqual(['cancel', 'destructive']);
    expect(nav.dispatch).not.toHaveBeenCalled();
    buttons[1]!.onPress!();
    expect(nav.dispatch).toHaveBeenCalledWith(back);
  });

  it("doesn't ask when leaving on purpose (after saving or deleting)", () => {
    const { result } = renderHook(() => useConfirmDiscard(true));
    act(() => result.current());
    leaveScreen();
    expect(rn.alert).not.toHaveBeenCalled();
    expect(nav.dispatch).toHaveBeenCalledWith(back);
  });
});

describe('useServerChoice', () => {
  it('is Subby Sync unless your own server is picked, and ready only with an address', () => {
    const { result } = renderHook(() => useServerChoice());
    expect(result.current).toMatchObject({ server: OFFICIAL_SERVER, ready: true, custom: false, field: null });
    expect(result.current.toggle).not.toBeNull();

    // The toggle's link switches to your own server.
    act(() => (result.current.toggle as { props: { children: { props: { onPress: () => void } } } }).props.children.props.onPress());
    expect(result.current).toMatchObject({ server: '', ready: false, custom: true });
    const field = result.current.field as { props: { children: { props: { onChangeText?: (v: string) => void } }[] } };
    act(() => field.props.children[1]!.props.onChangeText!('  '));
    expect(result.current.ready).toBe(false);
    act(() => (result.current.field as typeof field).props.children[1]!.props.onChangeText!('https://sync.example.org'));
    expect(result.current).toMatchObject({ server: 'https://sync.example.org', ready: true });
  });

  it('offers only another server when already on Subby Sync', () => {
    const { result } = renderHook(() => useServerChoice({ customOnly: true }));
    expect(result.current).toMatchObject({ custom: true, toggle: null, ready: false });
  });
});

describe('useScreenBottom', () => {
  it('adds the system bar to the bottom padding', () => {
    expect(renderHook(() => useScreenBottom()).result.current).toBe(40 + 34);
    rn.bottom = 0;
    expect(renderHook(() => useScreenBottom(16)).result.current).toBe(16);
  });
});
