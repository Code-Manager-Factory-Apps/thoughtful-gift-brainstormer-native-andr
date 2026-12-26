import {
  computeFingerprint,
  computeSessionSas,
  deriveSessionKeys,
  deriveSharedSecret,
  fromBase64Url,
  generateEcdhKeyPair,
  toBase64Url,
} from './crypto.ts';
import type { KeyPairBundle, SessionCryptoKeys } from './crypto.ts';
import { TransportError } from './types.ts';
import type { DeviceIdentity } from './types.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface RtcDataChannelLike {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((err: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface RtcSessionDescriptionLike {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface RtcPeerConnectionLike {
  readonly iceGatheringState: 'new' | 'gathering' | 'complete';
  readonly connectionState?: string;
  readonly localDescription: RtcSessionDescriptionLike | null;
  onicegatheringstatechange: (() => void) | null;
  ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  createDataChannel(label: string, options?: { ordered?: boolean }): RtcDataChannelLike;
  createOffer(): Promise<RtcSessionDescriptionLike>;
  createAnswer(): Promise<RtcSessionDescriptionLike>;
  setLocalDescription(desc: RtcSessionDescriptionLike): Promise<void>;
  setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void>;
  close(): void;
}

export type RtcFactory = (config: { iceServers: [] }) => RtcPeerConnectionLike;

export interface WebRtcOfferBundle {
  v: 1;
  kind: 'offer';
  inviteId: string;
  roomId: string;
  boardId: string;
  hostId: string;
  hostLabel: string;
  hostIdentityPubB64: string;
  hostEphemeralPubB64: string;
  sdp: string;
  expiresAt: number;
}

export interface WebRtcAnswerBundle {
  v: 1;
  kind: 'answer';
  inviteId: string;
  roomId: string;
  peerId: string;
  peerLabel: string;
  peerIdentityPubB64: string;
  peerEphemeralPubB64: string;
  sdp: string;
}

export function defaultRtcFactory(config: { iceServers: [] }): RtcPeerConnectionLike {
  const Ctor = (globalThis as unknown as { RTCPeerConnection?: new (cfg: { iceServers: [] }) => RtcPeerConnectionLike })
    .RTCPeerConnection;
  if (!Ctor) {
    throw new TransportError('WEBRTC_UNAVAILABLE', 'RTCPeerConnection is unavailable in this environment.');
  }
  return new Ctor(config);
}

export function encodeBundle(bundle: WebRtcOfferBundle | WebRtcAnswerBundle): string {
  return toBase64Url(textEncoder.encode(JSON.stringify(bundle)));
}

export function decodeOfferBundle(payload: string): WebRtcOfferBundle {
  const raw = payload.startsWith('tgb://webrtc-offer/') ? payload.slice('tgb://webrtc-offer/'.length) : payload;
  try {
    const parsed = JSON.parse(textDecoder.decode(fromBase64Url(raw.trim()))) as WebRtcOfferBundle;
    if (
      parsed.v !== 1 ||
      parsed.kind !== 'offer' ||
      !parsed.inviteId ||
      !parsed.roomId ||
      !parsed.hostEphemeralPubB64 ||
      !parsed.sdp
    ) {
      throw new Error('Missing fields');
    }
    return parsed;
  } catch {
    throw new TransportError('INVALID_PAYLOAD', 'Invalid offline WebRTC offer payload.');
  }
}

export function decodeAnswerBundle(payload: string): WebRtcAnswerBundle {
  const raw = payload.startsWith('tgb://webrtc-answer/') ? payload.slice('tgb://webrtc-answer/'.length) : payload;
  try {
    const parsed = JSON.parse(textDecoder.decode(fromBase64Url(raw.trim()))) as WebRtcAnswerBundle;
    if (
      parsed.v !== 1 ||
      parsed.kind !== 'answer' ||
      !parsed.inviteId ||
      !parsed.roomId ||
      !parsed.peerEphemeralPubB64 ||
      !parsed.sdp
    ) {
      throw new Error('Missing fields');
    }
    return parsed;
  } catch {
    throw new TransportError('INVALID_PAYLOAD', 'Invalid offline WebRTC answer payload.');
  }
}

async function waitForIceGatheringComplete(pc: RtcPeerConnectionLike, timeoutMs = 2000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      pc.onicegatheringstatechange = null;
      resolve();
    }, timeoutMs);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.onicegatheringstatechange = null;
        resolve();
      }
    };
  });
}

export interface HostWebRtcPending {
  inviteId: string;
  roomId: string;
  boardId: string;
  expiresAt: number;
  pc: RtcPeerConnectionLike;
  channel: RtcDataChannelLike;
  ephemeral: KeyPairBundle;
  offerPayload: string;
  consumed: boolean;
}

export interface ActiveWebRtcLink {
  pc: RtcPeerConnectionLike;
  channel: RtcDataChannelLike;
  keys: SessionCryptoKeys;
  sas: string;
  peerId: string;
  peerLabel: string;
  peerIdentityPubB64: string;
  fingerprint: string;
}

export async function createHostOfflineOffer(
  rtcFactory: RtcFactory,
  params: {
    inviteId: string;
    roomId: string;
    boardId: string;
    identity: DeviceIdentity;
    hostLabel: string;
    expiresAt: number;
    iceTimeoutMs?: number;
  },
): Promise<HostWebRtcPending> {
  const ephemeral = await generateEcdhKeyPair(false);
  // Strictly zero STUN or TURN servers: offline / LAN ICE candidates only.
  const pc = rtcFactory({ iceServers: [] });
  const channel = pc.createDataChannel('tgb-sync', { ordered: true });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGatheringComplete(pc, params.iceTimeoutMs ?? 2000);
  const finalSdp = pc.localDescription?.sdp ?? offer.sdp;

  const bundle: WebRtcOfferBundle = {
    v: 1,
    kind: 'offer',
    inviteId: params.inviteId,
    roomId: params.roomId,
    boardId: params.boardId,
    hostId: params.identity.deviceId,
    hostLabel: params.hostLabel,
    hostIdentityPubB64: params.identity.publicKeyB64,
    hostEphemeralPubB64: ephemeral.publicKeyB64,
    sdp: finalSdp,
    expiresAt: params.expiresAt,
  };
  const offerPayload = encodeBundle(bundle);
  return {
    inviteId: params.inviteId,
    roomId: params.roomId,
    boardId: params.boardId,
    expiresAt: params.expiresAt,
    pc,
    channel,
    ephemeral,
    offerPayload,
    consumed: false,
  };
}

export async function acceptHostOfflineOffer(
  rtcFactory: RtcFactory,
  offerPayload: string,
  identity: DeviceIdentity,
  peerLabel: string,
  now = Date.now(),
  iceTimeoutMs = 2000,
): Promise<{
  offer: WebRtcOfferBundle;
  answerPayload: string;
  sas: string;
  hostFingerprint: string;
  linkPromise: Promise<ActiveWebRtcLink>;
  pc: RtcPeerConnectionLike;
}> {
  const offer = decodeOfferBundle(offerPayload);
  if (now > offer.expiresAt) {
    throw new TransportError('INVITE_EXPIRED', 'This offline WebRTC invitation has expired.');
  }

  const ephemeral = await generateEcdhKeyPair(false);
  const pc = rtcFactory({ iceServers: [] });

  const channelPromise = new Promise<RtcDataChannelLike>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new TransportError('SESSION_CLOSED', 'Timed out waiting for WebRTC data channel.'));
    }, 30_000);
    pc.ondatachannel = (event) => {
      clearTimeout(timer);
      resolve(event.channel);
    };
  });

  await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceGatheringComplete(pc, iceTimeoutMs);
  const finalSdp = pc.localDescription?.sdp ?? answer.sdp;

  const shared = await deriveSharedSecret(ephemeral.privateKey, offer.hostEphemeralPubB64);
  const keys = await deriveSessionKeys(shared, offer.roomId, 'peer');
  const sas = await computeSessionSas(offer.roomId, offer.hostEphemeralPubB64, ephemeral.publicKeyB64);
  const hostFingerprint = await computeFingerprint(offer.hostIdentityPubB64);

  const answerBundle: WebRtcAnswerBundle = {
    v: 1,
    kind: 'answer',
    inviteId: offer.inviteId,
    roomId: offer.roomId,
    peerId: identity.deviceId,
    peerLabel,
    peerIdentityPubB64: identity.publicKeyB64,
    peerEphemeralPubB64: ephemeral.publicKeyB64,
    sdp: finalSdp,
  };

  const linkPromise = channelPromise.then((channel) => ({
    pc,
    channel,
    keys,
    sas,
    peerId: offer.hostId,
    peerLabel: offer.hostLabel,
    peerIdentityPubB64: offer.hostIdentityPubB64,
    fingerprint: hostFingerprint,
  }));

  return {
    offer,
    answerPayload: encodeBundle(answerBundle),
    sas,
    hostFingerprint,
    linkPromise,
    pc,
  };
}

export async function completeHostOfflineAnswer(
  pending: HostWebRtcPending,
  answerPayload: string,
  now = Date.now(),
): Promise<ActiveWebRtcLink> {
  if (pending.consumed) {
    throw new TransportError('INVITE_CONSUMED', 'This invitation has already been used.');
  }
  if (now > pending.expiresAt) {
    throw new TransportError('INVITE_EXPIRED', 'This invitation has expired.');
  }
  const answer = decodeAnswerBundle(answerPayload);
  if (answer.inviteId !== pending.inviteId || answer.roomId !== pending.roomId) {
    throw new TransportError('INVALID_PAYLOAD', 'Answer does not match this invitation.');
  }

  pending.consumed = true;
  const shared = await deriveSharedSecret(pending.ephemeral.privateKey, answer.peerEphemeralPubB64);
  const keys = await deriveSessionKeys(shared, pending.roomId, 'host');
  const sas = await computeSessionSas(
    pending.roomId,
    pending.ephemeral.publicKeyB64,
    answer.peerEphemeralPubB64,
  );
  const peerFingerprint = await computeFingerprint(answer.peerIdentityPubB64);

  await pending.pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });

  return {
    pc: pending.pc,
    channel: pending.channel,
    keys,
    sas,
    peerId: answer.peerId,
    peerLabel: answer.peerLabel,
    peerIdentityPubB64: answer.peerIdentityPubB64,
    fingerprint: peerFingerprint,
  };
}
