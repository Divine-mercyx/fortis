import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

import { env } from '../config/env';

/*
 * Encrypts small secrets the API has to read back, such as authenticator secrets: AES-256-GCM, a
 * random nonce per value, stored as `v1.<nonce>.<tag>.<ciphertext>` in base64url. A database dump
 * alone doesn't give anyone the codes.
 *
 * The key is TWO_FACTOR_KEY when set. Otherwise it's derived from RULES_SIGNING_PRIVATE_KEY, which
 * production already requires, so turning on 2FA needs no new setting. TWO_FACTOR_KEY can be added at
 * any time: new values use it, and values written before are still read with the derived key. Once it's
 * set, never change or remove it. Changing the rule-signing key makes values from before unreadable.
 */

/** The key new values use, then any key older values may have been written with. */
export function deriveKeys(twoFactorKey: string | undefined, signingKey: string | undefined): Buffer[] {
  const keys: Buffer[] = [];
  if (twoFactorKey) keys.push(createHash('sha256').update(twoFactorKey).digest());
  if (signingKey) keys.push(Buffer.from(hkdfSync('sha256', signingKey, 'fortis', 'two-factor-secrets', 32)));
  return keys.length ? keys : [createHash('sha256').update('fortis-development-only-two-factor-key').digest()];
}

let cached: Buffer[] | null = null;
const keys = () => (cached ??= deriveKeys(env.TWO_FACTOR_KEY, env.RULES_SIGNING_PRIVATE_KEY));
/** Tests switch keys. */
export const setKeys = (k: Buffer[] | null) => void (cached = k);

export function seal(plain: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys()[0]!, nonce);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

export function open(sealed: string): string {
  const [version, nonce, tag, body] = sealed.split('.');
  if (version !== 'v1' || !nonce || !tag || body === undefined) throw new Error('Unreadable sealed value.');
  for (const key of keys()) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'), { authTagLength: 16 });
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      /* written with another key: try the next one */
    }
  }
  throw new Error('Unreadable sealed value.');
}

/** A short proof that we wrote `text`, for links that must work without signing in. */
export function sign(purpose: string, text: string): string {
  return proof(keys()[0]!, purpose, text);
}
const proof = (key: Buffer, purpose: string, text: string) => createHmac('sha256', key).update(`${purpose}:${text}`).digest('base64url');

export function signedBy(purpose: string, text: string, given: string): boolean {
  const got = Buffer.from(given);
  return keys().some((key) => {
    const want = Buffer.from(proof(key, purpose, text));
    return want.length === got.length && timingSafeEqual(want, got);
  });
}
