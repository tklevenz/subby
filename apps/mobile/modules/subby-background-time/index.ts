import { requireOptionalNativeModule } from 'expo';

type SubbyBackgroundTime = {
  /** Asks the system for time to finish work after the app leaves the screen, at most `seconds`. */
  begin(seconds: number): void;
  /** The work is done: give the time back. */
  end(): void;
};

/** Null in Expo Go. */
export const backgroundTime = requireOptionalNativeModule<SubbyBackgroundTime>('SubbyBackgroundTime');
