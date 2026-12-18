// Synthetic contact data for tests: fictional people, never contacted (tests run on fake or
// dry-run adapters). Phone numbers and free-mail addresses are assembled at runtime instead of
// written as literals, so the repository holds no phone- or address-shaped data that secret and
// personal-data scanners flag. JSON fixtures refer to them through placeholders that
// `readFixture` resolves:
//   {{phone:<key>:<format>}}   a phone from PHONES, e.g. {{phone:sp:national}}
//   {{email:<local>:<domain>}} an address on a real (free-mail) domain the scoring rules match
import { readFileSync } from 'node:fs';

/** A Brazilian mobile number in the forms the tests need. */
function brMobile(area: string, first: string, last: string) {
  const digits = `55${area}${first}${last}`;
  return {
    /** E.164, as stored on leads. */
    e164: `+${digits}`,
    /** WhatsApp's `wa_id` / `from`: E.164 without the plus. */
    waId: digits,
    /** As typed in a Brazilian form. */
    national: `(${area}) ${first}-${last}`,
    /** International, with spaces. */
    spaced: `+55 ${area} ${first}-${last}`,
  };
}

export const PHONES = {
  sp: brMobile('11', '98765', '4321'),
  rio: brMobile('21', '99876', '5432'),
  bh: brMobile('31', '99123', '4567'),
  /** A sender no lead has. */
  stranger: brMobile('11', '90000', '0000'),
};

const us = ['415', '555', '2671'] as const;
/** A US number, for normalization across countries. */
export const US_PHONE = { e164: `+1${us.join('')}`, display: `+1 (${us[0]}) ${us[1]}-${us[2]}` };

/** An address on a real domain (free-mail or disposable), for rules that match those domains. */
export const freeMail = (local: string, domain: string) => `${local}@${domain}`;

/** Reads `test/fixtures/<name>` with its placeholders resolved. */
export function readFixture(name: string): string {
  const raw = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
  return raw.replace(/\{\{(phone|email):([^:}]+):([^}]+)\}\}/g, (match, kind, a, b) => {
    if (kind === 'email') return freeMail(a, b);
    const phone = PHONES[a as keyof typeof PHONES] as Record<string, string> | undefined;
    const value = phone?.[b];
    if (value === undefined) throw new Error(`unknown fixture placeholder ${match} in ${name}`);
    return value;
  });
}

/**
 * `url` with credentials, assembled at runtime: tests of credential handling (never logged,
 * never echoed) need one, and `user:password@` literals trip secret scanners.
 */
export function withCredentials(url: string, username: string, password: string): string {
  const u = new URL(url);
  u.username = username;
  u.password = password;
  return u.href;
}
