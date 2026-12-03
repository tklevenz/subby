import { ed25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
import { concatBytes, utf8ToBytes } from './bytes';
import { decrypt, encrypt } from './aead';
import { randomBytes } from './random';

export type KeyPair = { secretKey: Uint8Array; publicKey: Uint8Array };
/**
 * A device (or the recovery key) has a signing pair for auth and the device log, and a box pair to receive keys.
 * The box pair is X-Wing (X25519 and ML-KEM-768 in one): a sealed key copied today stays closed unless both are broken,
 * so also to a later quantum computer. Its public key is made on first use: it's slow, and most syncs only sign.
 */
export type IdentityKeys = { readonly sign: KeyPair; readonly box: KeyPair };

/** An X-Wing public key: ML-KEM-768's (1184 bytes), then X25519's (32). */
export const BOX_KEY_BYTES = 1216;
const BOX_CIPHERTEXT_BYTES = 1120;

/** Both pairs from one 32-byte seed (domain-separated), so the recovery words can rebuild them. */
export function identityFromSeed(seed: Uint8Array): IdentityKeys {
  const derive = (info: string) => hkdf(sha256, seed, undefined, utf8ToBytes(info), 32);
  // X-Wing's secret key is its seed, so opening a sealed key never needs the public one.
  const boxSeed = derive('subby/identity/box/v2');
  let boxPublicKey: Uint8Array | undefined;
  return {
    sign: ed25519.keygen(derive('subby/identity/sign/v1')),
    box: {
      secretKey: boxSeed,
      get publicKey() {
        return (boxPublicKey ??= xwing.getPublicKey(boxSeed));
      },
    },
  };
}

export const newIdentity = () => identityFromSeed(randomBytes(32));

export const sign = (keys: IdentityKeys, message: Uint8Array) => ed25519.sign(message, keys.sign.secretKey);

type Verifier = (signPublicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean;

const nobleVerify: Verifier = (signPublicKey, message, signature) => ed25519.verify(signature, message, signPublicKey);

let verifier: Verifier = nobleVerify;

/**
 * Install a native Ed25519 verifier (the server uses `node:crypto`, ~15x faster than pure JS). It may be stricter
 * than noble's ZIP-215 rules (refusing non-canonical encodings no honest signer produces), never looser.
 */
export function setSignatureVerifier(next: Verifier): void {
  verifier = next;
}

export function verify(signPublicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (signPublicKey.length !== 32 || signature.length !== 64) return false;
  try {
    return verifier(signPublicKey, message, signature);
  } catch {
    return false;
  }
}

// X-Wing's shared secret already depends on the recipient's key; the salt binds the whole ciphertext too.
const sealKey = (shared: Uint8Array, cipherText: Uint8Array) => hkdf(sha256, shared, cipherText, utf8ToBytes('subby/seal/v2'), 32);

/**
 * Anonymous sealed box: only the holder of `recipientBoxPublicKey`'s secret can open it. Used to hand the
 * family key to a device or to the recovery key. Output: X-Wing ciphertext (1120) || nonce || ciphertext.
 */
export function seal(recipientBoxPublicKey: Uint8Array, plaintext: Uint8Array): Uint8Array {
  // Always our own random source: the library's default needs Web Crypto, which Hermes doesn't have.
  const { cipherText, sharedSecret } = xwing.encapsulate(recipientBoxPublicKey, randomBytes(64));
  return concatBytes(cipherText, encrypt(sealKey(sharedSecret, cipherText), plaintext));
}

export function openSealed(keys: IdentityKeys, box: Uint8Array): Uint8Array {
  const cipherText = box.subarray(0, BOX_CIPHERTEXT_BYTES);
  const shared = xwing.decapsulate(cipherText, keys.box.secretKey);
  return decrypt(sealKey(shared, cipherText), box.subarray(BOX_CIPHERTEXT_BYTES));
}
