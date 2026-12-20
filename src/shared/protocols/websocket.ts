/**
 * WebSocket Pairing & Handshake Protocol (additive v1 extension).
 *
 * Alur:
 *   GET /ws-config  -> { wsPort, challengeNonce, expiresInMs, protocolVersion }
 *   WS_HELLO        -> extension mengirim identitas ECDSA + signature(challenge) + ECDH pubkey
 *   WS_PAIRING_PENDING (hanya jika belum trusted)
 *   WS_HANDSHAKE_COMPLETE -> host ECDH pubkey + sessionId + sessionToken
 *
 * Setelah WS_HANDSHAKE_COMPLETE, semua pesan wajib berupa EncryptedMessageEnvelope
 * (AES-256-GCM + signature HMAC + sessionToken).
 *
 * @module protocols/websocket
 */

/** Versi protokol WebSocket (additive terhadap PROTCOL_VERSION native messaging = 1). */
export const WS_PROTOCOL_VERSION = 1;

/** Path discovery HTTP. */
export const WS_DISCOVERY_PATH = '/ws-config';

/** Tipe pesan kontrol/plaintext pada fase WebSocket handshake. */
export enum WsMessageType {
  WS_HELLO = 'WS_HELLO',
  WS_PAIRING_PENDING = 'WS_PAIRING_PENDING',
  WS_HANDSHAKE_COMPLETE = 'WS_HANDSHAKE_COMPLETE',
  WS_PAIRING_REJECTED = 'WS_PAIRING_REJECTED',
  WS_PAIRING_TIMEOUT = 'WS_PAIRING_TIMEOUT',
  WS_ERROR = 'WS_ERROR',
}

/** Response discovery endpoint (tanpa JWT). */
export interface WsDiscoveryConfig {
  wsPort: number;
  challengeNonce: string;
  expiresInMs: number;
  protocolVersion: number;
}

/** Extension -> Host: identitas + signature challenge + ephemeral ECDH public key. */
export interface WsHelloMessage {
  type: WsMessageType.WS_HELLO;
  extensionId: string;
  browser: string;
  identityPublicKey: string;
  signature: string;
  ecdhPublicKey: string;
  challengeNonce: string;
}

/** Host -> Extension: menunggu persetujuan user di desktop (SAS 6 karakter). */
export interface WsPairingPendingMessage {
  type: WsMessageType.WS_PAIRING_PENDING;
  pairingId: string;
  sasCode: string;
  expiresInMs: number;
  protocolVersion: number;
  timestamp: number;
}

/** Host -> Extension: handshake selesai, kunci sesi siap. */
export interface WsHandshakeCompleteMessage {
  type: WsMessageType.WS_HANDSHAKE_COMPLETE;
  hostEcdhPublicKey: string;
  sessionId: string;
  sessionToken: string;
  protocolVersion: number;
  timestamp: number;
}

/** Host -> Extension: pairing ditolak user atau timeout. */
export interface WsPairingRejectedMessage {
  type: WsMessageType.WS_PAIRING_REJECTED | WsMessageType.WS_PAIRING_TIMEOUT;
  pairingId?: string;
  reason: string;
  protocolVersion: number;
  timestamp: number;
}

/** Host -> Extension: error pada fase handshake. */
export interface WsErrorMessage {
  type: WsMessageType.WS_ERROR;
  code: string;
  message: string;
  protocolVersion: number;
  timestamp: number;
}

export type WsControlMessage =
  | WsHelloMessage
  | WsPairingPendingMessage
  | WsHandshakeCompleteMessage
  | WsPairingRejectedMessage
  | WsErrorMessage;
