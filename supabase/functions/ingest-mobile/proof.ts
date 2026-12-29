import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';

const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const token = /^v1\.([A-Za-z0-9_-]{1,700})\.([A-Za-z0-9_-]{43})$/;
const projects = {
  development: 'etlrolvhpgzyhxldbmko',
  production: 'dzpmghuwopnoohuxzcdx',
} as const;
export type MobileEnvironment = keyof typeof projects;

export interface MobileProof {
  sub: string;
  body_sha256: string;
  exp: number;
}

export function mobileProofVerifier(secret: string | undefined, environment: MobileEnvironment = 'development') {
  if (!secret || !hex.test(secret)) return null;
  const project = projects[environment];
  if (!project) return null;
  const key = Buffer.from(secret, 'hex');
  return (value: string | null, nowMs: number): MobileProof | null => {
    const match = value && value.length <= 747 ? token.exec(value) : null;
    if (!match) return null;
    const [, payload, signature] = match;
    const supplied = Buffer.from(signature, 'base64url');
    const expected = createHmac('sha256', key).update(`v1.${payload}`).digest();
    if (supplied.length !== expected.length || supplied.toString('base64url') !== signature ||
        !timingSafeEqual(expected, supplied)) return null;
    try {
      const encoded = Buffer.from(payload, 'base64url');
      if (encoded.toString('base64url') !== payload) return null;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(encoded);
      const claims = JSON.parse(text);
      if (!claims || typeof claims !== 'object' || Array.isArray(claims) ||
          Object.keys(claims).length !== 6 ||
          claims.purpose !== 'healthseer-mobile-ingest' ||
          claims.project !== project ||
          typeof claims.sub !== 'string' || !uuid.test(claims.sub) ||
          typeof claims.body_sha256 !== 'string' || !hex.test(claims.body_sha256) ||
          !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) return null;
      const now = Math.floor(nowMs / 1000);
      if (!Number.isSafeInteger(now) || claims.iat > now + 5 || claims.exp <= now ||
          claims.exp <= claims.iat || claims.exp - claims.iat > 60) return null;
      return { sub: claims.sub, body_sha256: claims.body_sha256, exp: claims.exp };
    } catch {
      return null;
    }
  };
}
