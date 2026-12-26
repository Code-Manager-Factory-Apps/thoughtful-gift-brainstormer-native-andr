import { TransportError } from './types.ts';
import type { TransportFrame } from './types.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const SHORT_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function getCrypto(): Crypto {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new Error('WebCrypto SubtleCrypto is unavailable in this environment.');
  }
  return globalThis.crypto;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  getCrypto().getRandomValues(out);
  return out;
}

export function randomId(byteLength = 12): string {
  return toBase64Url(randomBytes(byteLength));
}

export function randomShortCode(length = 6): string {
  const bytes = randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
  }
  return code;
}

export function normalizeShortCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export interface KeyPairBundle {
  privateKey: CryptoKey;
  publicKeyB64: string;
  fingerprint: string;
}

export async function generateEcdhKeyPair(extractablePrivate = false): Promise<KeyPairBundle> {
  const subtle = getCrypto().subtle;
  const keyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    extractablePrivate,
    ['deriveBits'],
  );
  const spki = new Uint8Array(await subtle.exportKey('spki', keyPair.publicKey));
  const publicKeyB64 = toBase64Url(spki);
  const fingerprint = await computeFingerprint(publicKeyB64);
  return {
    privateKey: keyPair.privateKey,
    publicKeyB64,
    fingerprint,
  };
}

export async function computeFingerprint(publicKeyB64: string): Promise<string> {
  const digest = new Uint8Array(
    await getCrypto().subtle.digest('SHA-256', fromBase64Url(publicKeyB64) as BufferSource),
  );
  const hex = Array.from(digest.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

export async function computeSessionSas(
  roomId: string,
  hostPubB64: string,
  peerPubB64: string,
): Promise<string> {
  const ordered = [hostPubB64, peerPubB64].sort();
  const material = textEncoder.encode(`${roomId}|${ordered[0]}|${ordered[1]}`);
  const digest = new Uint8Array(await getCrypto().subtle.digest('SHA-256', material));
  const num = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  return String(num % 1_000_000).padStart(6, '0');
}

export async function deriveSharedSecret(
  privateKey: CryptoKey,
  peerPublicKeyB64: string,
): Promise<Uint8Array> {
  const subtle = getCrypto().subtle;
  const peerKey = await subtle.importKey(
    'spki',
    fromBase64Url(peerPublicKeyB64) as BufferSource,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const bits = await subtle.deriveBits(
    { name: 'ECDH', public: peerKey },
    privateKey,
    256,
  );
  return new Uint8Array(bits);
}

export async function computeCodeProof(
  sharedSecret: Uint8Array,
  shortCode: string,
  roomId: string,
  hostPubB64: string,
  peerPubB64: string,
): Promise<string> {
  const subtle = getCrypto().subtle;
  const normalized = normalizeShortCode(shortCode);
  const hmacKey = await subtle.importKey(
    'raw',
    textEncoder.encode(`tgb-pake-v1:${normalized}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const transcript = textEncoder.encode(
    `${roomId}|${hostPubB64}|${peerPubB64}|${toBase64Url(sharedSecret)}`,
  );
  const mac = new Uint8Array(await subtle.sign('HMAC', hmacKey, transcript));
  return toBase64Url(mac);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export interface SessionCryptoKeys {
  txKey: CryptoKey;
  rxKey: CryptoKey;
  txDir: number;
  rxDir: number;
}

export async function deriveSessionKeys(
  sharedSecret: Uint8Array,
  roomId: string,
  role: 'host' | 'peer',
): Promise<SessionCryptoKeys> {
  const subtle = getCrypto().subtle;
  const baseKey = await subtle.importKey(
    'raw',
    sharedSecret as BufferSource,
    'HKDF',
    false,
    ['deriveKey'],
  );
  const salt = textEncoder.encode(`tgb-session-v1:${roomId}`);
  const hostToPeer = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode('host->peer') },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const peerToHost = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode('peer->host') },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  if (role === 'host') {
    return { txKey: hostToPeer, rxKey: peerToHost, txDir: 1, rxDir: 2 };
  }
  return { txKey: peerToHost, rxKey: hostToPeer, txDir: 2, rxDir: 1 };
}

function buildNonce(directionByte: number, seq: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce[0] = directionByte;
  const hi = Math.floor(seq / 0x100000000);
  const lo = seq >>> 0;
  nonce[4] = (hi >>> 24) & 0xff;
  nonce[5] = (hi >>> 16) & 0xff;
  nonce[6] = (hi >>> 8) & 0xff;
  nonce[7] = hi & 0xff;
  nonce[8] = (lo >>> 24) & 0xff;
  nonce[9] = (lo >>> 16) & 0xff;
  nonce[10] = (lo >>> 8) & 0xff;
  nonce[11] = lo & 0xff;
  return nonce;
}

export interface EncryptedEnvelope {
  v: 1;
  seq: number;
  dir: number;
  ct: string;
}

export async function encryptFrame(
  txKey: CryptoKey,
  directionByte: number,
  seq: number,
  frame: TransportFrame,
): Promise<EncryptedEnvelope> {
  const subtle = getCrypto().subtle;
  const nonce = buildNonce(directionByte, seq);
  const isBytes = frame.payload instanceof Uint8Array;
  const serialized = JSON.stringify({
    type: frame.type,
    kind: isBytes ? 'bytes' : 'text',
    data: isBytes ? toBase64Url(frame.payload as Uint8Array) : frame.payload,
    timestamp: frame.timestamp ?? Date.now(),
  });
  const aad = textEncoder.encode(`tgb-v1:${directionByte}:${seq}`);
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
      txKey,
      textEncoder.encode(serialized) as BufferSource,
    ),
  );
  return { v: 1, seq, dir: directionByte, ct: toBase64Url(ciphertext) };
}

export async function decryptFrame(
  rxKey: CryptoKey,
  expectedDirectionByte: number,
  envelope: EncryptedEnvelope,
): Promise<TransportFrame> {
  if (envelope.v !== 1 || envelope.dir !== expectedDirectionByte || !Number.isInteger(envelope.seq) || envelope.seq < 1) {
    throw new TransportError('INVALID_PAYLOAD', 'Malformed encrypted frame envelope.');
  }
  const subtle = getCrypto().subtle;
  const nonce = buildNonce(expectedDirectionByte, envelope.seq);
  const aad = textEncoder.encode(`tgb-v1:${expectedDirectionByte}:${envelope.seq}`);
  let plaintextBytes: ArrayBuffer;
  try {
    plaintextBytes = await subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
      rxKey,
      fromBase64Url(envelope.ct) as BufferSource,
    );
  } catch {
    throw new TransportError('INVALID_PAYLOAD', 'Frame authentication failed.');
  }
  const parsed = JSON.parse(textDecoder.decode(new Uint8Array(plaintextBytes))) as {
    type: string;
    kind: 'bytes' | 'text';
    data: string;
    timestamp: number;
  };
  return {
    type: parsed.type,
    payload: parsed.kind === 'bytes' ? fromBase64Url(parsed.data) : parsed.data,
    seq: envelope.seq,
    timestamp: parsed.timestamp,
  };
}

/**
 * Sliding-window replay guard rejecting duplicate or out-of-window sequence numbers.
 */
export class ReplayGuard {
  private highestSeq = 0;
  private readonly seen = new Set<number>();
  private readonly windowSize: number;

  constructor(windowSize = 64) {
    this.windowSize = windowSize;
  }

  checkAndMark(seq: number): void {
    if (!Number.isInteger(seq) || seq < 1) {
      throw new TransportError('INVALID_PAYLOAD', 'Sequence number must be a positive integer.');
    }
    if (this.seen.has(seq)) {
      throw new TransportError('REPLAY_DETECTED', `Replayed frame sequence ${seq} rejected.`);
    }
    if (this.highestSeq > 0 && seq <= this.highestSeq - this.windowSize) {
      throw new TransportError('REPLAY_DETECTED', `Stale frame sequence ${seq} outside replay window.`);
    }
    if (seq > this.highestSeq) {
      const cutoff = seq - this.windowSize;
      for (const s of this.seen) {
        if (s <= cutoff) this.seen.delete(s);
      }
      this.highestSeq = seq;
    }
    this.seen.add(seq);
  }
}
