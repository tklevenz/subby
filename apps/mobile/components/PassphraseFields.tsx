import { t } from '@subby/shared/i18n';
import React, { useState } from 'react';
import { Text } from 'react-native';
import { FieldLabel, TextField } from './ui';

export const MIN_PASSPHRASE = 8;

/** A passphrase typed twice: `valid` once it's long enough and both match; `ready` also while it's still empty. */
export function usePassphrase() {
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const tooShort = passphrase.length > 0 && passphrase.length < MIN_PASSPHRASE;
  const mismatch = passphrase.length > 0 && confirm.length > 0 && confirm !== passphrase;
  const ready = passphrase.length === 0 || (!tooShort && confirm === passphrase);
  return { passphrase, setPassphrase, confirm, setConfirm, tooShort, mismatch, ready, valid: passphrase.length > 0 && ready };
}

export type PassphraseState = ReturnType<typeof usePassphrase>;

/**
 * The passphrase fields for a backup (the manual file, automatic backups): the second field appears once something
 * is typed, and the hint says what's wrong, or that a forgotten one can't be recovered, or `emptyHint`.
 */
export function PassphraseFields({ state, label, placeholder, emptyHint }: { state: PassphraseState; label: string; placeholder?: string; emptyHint: string }) {
  const { passphrase, setPassphrase, confirm, setConfirm, tooShort, mismatch } = state;
  return (
    <>
      <FieldLabel>{label}</FieldLabel>
      <TextField
        value={passphrase}
        onChangeText={setPassphrase}
        accessibilityLabel={label}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={placeholder}
      />
      {passphrase ? (
        <TextField
          value={confirm}
          onChangeText={setConfirm}
          accessibilityLabel={t('backup.again')}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t('backup.again')}
          className="mt-2"
        />
      ) : null}
      <Text className={`text-xs mt-2 ml-1 leading-5 ${tooShort || mismatch ? 'text-red-soft' : 'text-ink-faint'}`}>
        {tooShort ? t('backup.tooShort', { count: MIN_PASSPHRASE }) : mismatch ? t('backup.mismatch') : passphrase ? t('backup.forget') : emptyHint}
      </Text>
    </>
  );
}
