/**
 * Deterministic, synchronous, zero-dependency hashing & PRNG utilities.
 * Safe across Bun backend, browser frontend, and Spindle's static security scanner.
 */

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    '{' +
    entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',') +
    '}'
  );
}

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

/** True 64-bit FNV-1a (two independent 64-bit salted lanes -> 128-bit hex digest). */
export function hashString(input: string): string {
  let h1 = FNV64_OFFSET;
  let h2 = 0x84222325cbf29ce4n;
  for (let i = 0; i < input.length; i++) {
    const c = BigInt(input.charCodeAt(i));
    h1 = ((h1 ^ c) * FNV64_PRIME) & MASK64;
    h2 = ((h2 ^ (c + 0x9e3779b9n)) * FNV64_PRIME) & MASK64;
  }
  return h1.toString(16).padStart(16, '0') + h2.toString(16).padStart(16, '0');
}

export function hashValue(value: unknown): string {
  return hashString(canonicalJson(value));
}

/**
 * Deterministic float in [0, 1) derived from a string seed via SplitMix32 mixing.
 */
export function seededRandom(seed: string): number {
  let h = 0x9e3779b9;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
  }
  h = Math.imul(h ^ (h >>> 16), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x100000000;
}

/** Truncate arbitrary trace payload values so ring buffers stay bounded in memory. */
export function truncateForTrace(value: unknown, maxChars = 4096): unknown {
  if (typeof value === 'string') {
    return value.length > maxChars
      ? value.slice(0, maxChars) + `… [truncated ${value.length - maxChars} chars]`
      : value;
  }
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.length <= maxChars) return value;
    return serialized.slice(0, maxChars) + `… [truncated ${serialized.length - maxChars} chars]`;
  } catch {
    return '[unserializable]';
  }
}
