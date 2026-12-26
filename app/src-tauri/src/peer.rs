//! Native LAN discovery, authenticated pairing, encrypted session framing,
//! replay protection, and peer revocation for Tauri v2.
//!
//! Uses only Rust `std` + `serde` + `serde_json` + `tauri` so it compiles cleanly
//! without requiring extra third-party crypto crates in `Cargo.toml`.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_FAILED_CODE_ATTEMPTS: u32 = 5;
const REPLAY_WINDOW_SIZE: u64 = 64;
const LAN_DISCOVERY_PORT: u16 = 45123;
const MAX_FRAME_BYTES: usize = 1024 * 1024; // 1 MiB trust boundary

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn fill_random(buf: &mut [u8]) {
    #[cfg(unix)]
    {
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(buf).is_ok() {
                return;
            }
        }
    }
    // Fallback entropy mixer if /dev/urandom is unavailable
    let mut seed = now_ms() ^ (buf.as_ptr() as u64);
    for (i, byte) in buf.iter_mut().enumerate() {
        let rs = std::collections::hash_map::RandomState::new();
        use std::hash::{BuildHasher, Hasher};
        let mut h = rs.build_hasher();
        h.write_u64(seed);
        h.write_usize(i);
        seed = h.finish();
        *byte = (seed & 0xff) as u8;
    }
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    fill_random(&mut buf);
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

fn random_short_code() -> String {
    const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let mut buf = [0u8; 6];
    fill_random(&mut buf);
    buf.iter()
        .map(|b| ALPHABET[(*b as usize) % ALPHABET.len()] as char)
        .collect()
}

fn normalize_short_code(code: &str) -> String {
    code.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

fn b64_encode(input: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        }
    }
    out
}

fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((c - b'0' + 52) as u32),
            b'-' | b'+' => Ok(62),
            b'_' | b'/' => Ok(63),
            _ => Err("Invalid base64 character".to_string()),
        }
    }
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| *b != b'=' && !b.is_ascii_whitespace())
        .collect();
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    for chunk in bytes.chunks(4) {
        if chunk.len() < 2 {
            return Err("Invalid base64 length".to_string());
        }
        let v0 = val(chunk[0])?;
        let v1 = val(chunk[1])?;
        let v2 = if chunk.len() > 2 { val(chunk[2])? } else { 0 };
        let v3 = if chunk.len() > 3 { val(chunk[3])? } else { 0 };
        let n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
        out.push(((n >> 16) & 0xff) as u8);
        if chunk.len() > 2 {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if chunk.len() > 3 {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}

// --- Pure-Rust SHA-256, HMAC-SHA256, HKDF-SHA256 ---

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut padded = data.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k_pad = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        k_pad[..32].copy_from_slice(&hashed);
    } else {
        k_pad[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_pad[i];
        opad[i] ^= k_pad[i];
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(data);
    let inner_hash = sha256(&inner);
    let mut outer = Vec::with_capacity(64 + 32);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

fn hkdf_sha256(salt: &[u8], ikm: &[u8], info: &[u8]) -> [u8; 32] {
    let prk = hmac_sha256(salt, ikm);
    let mut t1_in = Vec::with_capacity(info.len() + 1);
    t1_in.extend_from_slice(info);
    t1_in.push(0x01);
    hmac_sha256(&prk, &t1_in)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

// --- Pure-Rust X25519 (RFC 7748) ---

type Fe = [i64; 16];

fn fe_zero() -> Fe {
    [0; 16]
}

fn fe_one() -> Fe {
    let mut r = [0; 16];
    r[0] = 1;
    r
}

fn fe_from_bytes(s: &[u8; 32]) -> Fe {
    let mut h = [0i64; 16];
    for i in 0..16 {
        h[i] = (s[2 * i] as i64) + ((s[2 * i + 1] as i64) << 8);
    }
    h[15] &= 0x7fff;
    h
}

fn fe_carry(o: &mut Fe) {
    for i in 0..16 {
        o[i] += 1 << 16;
        let c = o[i] >> 16;
        o[(i + 1) * usize::from(i < 15)] += c - 1 + 37 * (c - 1) * i64::from(i == 15);
        o[i] -= c << 16;
    }
}

fn fe_add(a: &Fe, b: &Fe) -> Fe {
    let mut o = [0i64; 16];
    for i in 0..16 {
        o[i] = a[i] + b[i];
    }
    o
}

fn fe_sub(a: &Fe, b: &Fe) -> Fe {
    let mut o = [0i64; 16];
    for i in 0..16 {
        o[i] = a[i] - b[i];
    }
    o
}

fn fe_mul(a: &Fe, b: &Fe) -> Fe {
    let mut t = [0i64; 31];
    for i in 0..16 {
        for j in 0..16 {
            t[i + j] += a[i] * b[j];
        }
    }
    for i in 0..15 {
        t[i] += 38 * t[i + 16];
    }
    let mut o = [0i64; 16];
    o.copy_from_slice(&t[..16]);
    fe_carry(&mut o);
    fe_carry(&mut o);
    o
}

fn fe_sq(a: &Fe) -> Fe {
    fe_mul(a, a)
}

fn fe_inv(a: &Fe) -> Fe {
    let mut c = *a;
    for i in (0..=253).rev() {
        c = fe_sq(&c);
        if i != 2 && i != 4 {
            c = fe_mul(&c, a);
        }
    }
    c
}

fn fe_to_bytes(n: &Fe) -> [u8; 32] {
    let mut t = *n;
    fe_carry(&mut t);
    fe_carry(&mut t);
    fe_carry(&mut t);
    let mut m = [0i64; 16];
    for _ in 0..2 {
        m[0] = t[0] - 0xffed;
        for i in 1..15 {
            m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
            m[i - 1] &= 0xffff;
        }
        m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
        let b = (m[15] >> 16) & 1;
        m[14] &= 0xffff;
        let swap = 1 - b;
        for i in 0..16 {
            let x = swap * (t[i] ^ m[i]);
            t[i] ^= x;
        }
    }
    let mut o = [0u8; 32];
    for i in 0..16 {
        o[2 * i] = (t[i] & 0xff) as u8;
        o[2 * i + 1] = ((t[i] >> 8) & 0xff) as u8;
    }
    o
}

fn x25519(scalar: &[u8; 32], point: &[u8; 32]) -> [u8; 32] {
    let mut z = *scalar;
    z[0] &= 248;
    z[31] = (z[31] & 127) | 64;
    let x = fe_from_bytes(point);
    let mut a = fe_one();
    let mut b = x;
    let mut c = fe_zero();
    let mut d = fe_one();
    let c121665: Fe = [0xdb41, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

    for i in (0..255).rev() {
        let bit = ((z[i >> 3] >> (i & 7)) & 1) as i64;
        for j in 0..16 {
            let s1 = bit * (a[j] ^ b[j]);
            a[j] ^= s1;
            b[j] ^= s1;
            let s2 = bit * (c[j] ^ d[j]);
            c[j] ^= s2;
            d[j] ^= s2;
        }
        let e = fe_add(&a, &c);
        a = fe_sub(&a, &c);
        c = fe_add(&b, &d);
        b = fe_sub(&b, &d);
        d = fe_sq(&e);
        let f = fe_sq(&a);
        a = fe_mul(&c, &a);
        c = fe_mul(&b, &e);
        let e2 = fe_add(&a, &c);
        a = fe_sub(&a, &c);
        b = fe_sq(&a);
        c = fe_sub(&d, &f);
        a = fe_mul(&c, &c121665);
        a = fe_add(&a, &d);
        c = fe_mul(&c, &a);
        a = fe_mul(&d, &f);
        d = fe_mul(&b, &x);
        b = fe_sq(&e2);
        for j in 0..16 {
            let s1 = bit * (a[j] ^ b[j]);
            a[j] ^= s1;
            b[j] ^= s1;
            let s2 = bit * (c[j] ^ d[j]);
            c[j] ^= s2;
            d[j] ^= s2;
        }
    }
    let inv_c = fe_inv(&c);
    fe_to_bytes(&fe_mul(&a, &inv_c))
}

fn x25519_public_key(secret: &[u8; 32]) -> [u8; 32] {
    let mut base = [0u8; 32];
    base[0] = 9;
    x25519(secret, &base)
}

// --- Pure-Rust ChaCha20 + HMAC-SHA256 AEAD (Encrypt-then-MAC) ---

fn chacha20_block(key: &[u8; 32], counter: u32, nonce: &[u8; 12]) -> [u8; 64] {
    fn qr(s: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
        s[a] = s[a].wrapping_add(s[b]);
        s[d] ^= s[a];
        s[d] = s[d].rotate_left(16);
        s[c] = s[c].wrapping_add(s[d]);
        s[b] ^= s[c];
        s[b] = s[b].rotate_left(12);
        s[a] = s[a].wrapping_add(s[b]);
        s[d] ^= s[a];
        s[d] = s[d].rotate_left(8);
        s[c] = s[c].wrapping_add(s[d]);
        s[b] ^= s[c];
        s[b] = s[b].rotate_left(7);
    }
    let mut state = [0u32; 16];
    state[0] = 0x61707865;
    state[1] = 0x3320646e;
    state[2] = 0x79622d32;
    state[3] = 0x6b206574;
    for i in 0..8 {
        state[4 + i] = u32::from_le_bytes([
            key[i * 4],
            key[i * 4 + 1],
            key[i * 4 + 2],
            key[i * 4 + 3],
        ]);
    }
    state[12] = counter;
    for i in 0..3 {
        state[13 + i] = u32::from_le_bytes([
            nonce[i * 4],
            nonce[i * 4 + 1],
            nonce[i * 4 + 2],
            nonce[i * 4 + 3],
        ]);
    }
    let mut working = state;
    for _ in 0..10 {
        qr(&mut working, 0, 4, 8, 12);
        qr(&mut working, 1, 5, 9, 13);
        qr(&mut working, 2, 6, 10, 14);
        qr(&mut working, 3, 7, 11, 15);
        qr(&mut working, 0, 5, 10, 15);
        qr(&mut working, 1, 6, 11, 12);
        qr(&mut working, 2, 7, 8, 13);
        qr(&mut working, 3, 4, 9, 14);
    }
    let mut out = [0u8; 64];
    for i in 0..16 {
        let w = working[i].wrapping_add(state[i]);
        out[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
    }
    out
}

fn chacha20_xor(key: &[u8; 32], nonce: &[u8; 12], data: &[u8]) -> Vec<u8> {
    let mut out = data.to_vec();
    for (idx, chunk) in out.chunks_mut(64).enumerate() {
        let block = chacha20_block(key, (idx + 1) as u32, nonce);
        for (i, b) in chunk.iter_mut().enumerate() {
            *b ^= block[i];
        }
    }
    out
}

fn build_nonce(dir: u8, seq: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[0] = dir;
    nonce[4..12].copy_from_slice(&seq.to_be_bytes());
    nonce
}

fn seal_frame(enc_key: &[u8; 32], mac_key: &[u8; 32], dir: u8, seq: u64, plaintext: &[u8]) -> Vec<u8> {
    let nonce = build_nonce(dir, seq);
    let ct = chacha20_xor(enc_key, &nonce, plaintext);
    let mut mac_input = Vec::with_capacity(12 + ct.len());
    mac_input.extend_from_slice(&nonce);
    mac_input.extend_from_slice(&ct);
    let tag = hmac_sha256(mac_key, &mac_input);
    let mut out = Vec::with_capacity(ct.len() + 32);
    out.extend_from_slice(&ct);
    out.extend_from_slice(&tag);
    out
}

fn open_frame(enc_key: &[u8; 32], mac_key: &[u8; 32], dir: u8, seq: u64, sealed: &[u8]) -> Result<Vec<u8>, String> {
    if sealed.len() < 32 {
        return Err("INVALID_PAYLOAD: frame too short".to_string());
    }
    let (ct, tag) = sealed.split_at(sealed.len() - 32);
    let nonce = build_nonce(dir, seq);
    let mut mac_input = Vec::with_capacity(12 + ct.len());
    mac_input.extend_from_slice(&nonce);
    mac_input.extend_from_slice(ct);
    let expected = hmac_sha256(mac_key, &mac_input);
    if !constant_time_eq(tag, &expected) {
        return Err("INVALID_PAYLOAD: frame authentication failed".to_string());
    }
    Ok(chacha20_xor(enc_key, &nonce, ct))
}

fn compute_fingerprint(pub_key: &[u8; 32]) -> String {
    let digest = sha256(pub_key);
    let hex: String = digest[..8].iter().map(|b| format!("{:02X}", b)).collect();
    format!("{}-{}-{}-{}", &hex[0..4], &hex[4..8], &hex[8..12], &hex[12..16])
}

// --- Public Tauri DTOs ---

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceIdentity {
    pub device_id: String,
    pub label: String,
    pub public_key_b64: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInvite {
    pub invite_id: String,
    pub room_id: String,
    pub board_id: String,
    pub mode: String,
    pub short_code: Option<String>,
    pub qr_payload: String,
    pub fingerprint: String,
    pub expires_at: u64,
    pub single_use: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredRoom {
    pub room_id: String,
    pub endpoint: String,
    pub fingerprint: String,
    pub discovered_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinSession {
    pub request_id: String,
    pub invite_id: String,
    pub room_id: String,
    pub mode: String,
    pub fingerprint: String,
    pub status: String,
    pub peer_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingJoinRequest {
    pub request_id: String,
    pub invite_id: String,
    pub room_id: String,
    pub peer_id: String,
    pub peer_label: String,
    pub fingerprint: String,
    pub received_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedPeer {
    pub peer_id: String,
    pub label: String,
    pub fingerprint: String,
    pub public_key_b64: String,
    pub paired_at: u64,
    pub last_seen_at: u64,
    pub status: String,
    pub mode: String,
    pub endpoint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerSession {
    pub peer_id: String,
    pub mode: String,
    pub fingerprint: String,
    pub established_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFrameDto {
    #[serde(rename = "type")]
    pub frame_type: String,
    pub payload_text: Option<String>,
    pub payload_b64: Option<String>,
    pub seq: u64,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLanEvent {
    pub kind: String,
    pub peer_id: Option<String>,
    pub frame: Option<NativeFrameDto>,
    pub request: Option<PendingJoinRequest>,
    pub status: Option<String>,
    pub reason: Option<String>,
}

// --- Replay Guard ---

#[derive(Debug, Default)]
pub struct ReplayGuard {
    highest_seq: u64,
    seen: HashSet<u64>,
}

impl ReplayGuard {
    pub fn check_and_mark(&mut self, seq: u64) -> Result<(), String> {
        if seq == 0 {
            return Err("INVALID_PAYLOAD: sequence must be >= 1".to_string());
        }
        if self.seen.contains(&seq) {
            return Err(format!("REPLAY_DETECTED: duplicate sequence {}", seq));
        }
        if self.highest_seq > REPLAY_WINDOW_SIZE && seq <= self.highest_seq - REPLAY_WINDOW_SIZE {
            return Err(format!("REPLAY_DETECTED: stale sequence {}", seq));
        }
        if seq > self.highest_seq {
            let cutoff = seq.saturating_sub(REPLAY_WINDOW_SIZE);
            self.seen.retain(|s| *s > cutoff);
            self.highest_seq = seq;
        }
        self.seen.insert(seq);
        Ok(())
    }
}

// --- Wire Protocol ---

#[derive(Debug, Serialize, Deserialize)]
struct ServerChallenge {
    room_id: String,
    host_id: String,
    host_ephemeral_pub: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct HandshakeHello {
    room_id: String,
    peer_id: String,
    peer_label: String,
    peer_identity_pub: String,
    peer_ephemeral_pub: String,
    code_proof: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct HandshakeAck {
    ok: bool,
    error: Option<String>,
    request_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct EncryptedWireEnvelope {
    seq: u64,
    dir: u8,
    ct_b64: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct InnerFramePayload {
    frame_type: String,
    payload_text: Option<String>,
    payload_b64: Option<String>,
    timestamp: u64,
}

fn write_packet(stream: &mut TcpStream, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_FRAME_BYTES {
        return Err("INVALID_PAYLOAD: packet exceeds maximum size".to_string());
    }
    let len = (bytes.len() as u32).to_be_bytes();
    stream.write_all(&len).map_err(|e| e.to_string())?;
    stream.write_all(bytes).map_err(|e| e.to_string())?;
    stream.flush().map_err(|e| e.to_string())?;
    Ok(())
}

fn read_packet(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut len_buf = [0u8; 4];
    stream.read_exact(&mut len_buf).map_err(|e| e.to_string())?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err("INVALID_PAYLOAD: packet size out of bounds".to_string());
    }
    let mut buf = vec![0u8; len];
    stream.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

// --- Internal State ---

struct ActiveInvite {
    invite_id: String,
    room_id: String,
    board_id: String,
    short_code: String,
    expires_at: u64,
    consumed: bool,
    failed_attempts: u32,
    host_ephemeral_secret: [u8; 32],
    host_ephemeral_pub: [u8; 32],
}

struct ActiveSession {
    stream: TcpStream,
    tx_enc: [u8; 32],
    tx_mac: [u8; 32],
    rx_enc: [u8; 32],
    rx_mac: [u8; 32],
    tx_dir: u8,
    rx_dir: u8,
    tx_seq: u64,
    replay_guard: ReplayGuard,
}

struct PendingConnection {
    request: PendingJoinRequest,
    peer_pub_b64: String,
    endpoint: String,
    session: ActiveSession,
}

struct InnerState {
    device_id: String,
    label: String,
    identity_secret: [u8; 32],
    identity_pub: [u8; 32],
    fingerprint: String,
    invites: HashMap<String, ActiveInvite>,
    pending: HashMap<String, PendingConnection>,
    trusted: HashMap<String, TrustedPeer>,
    revoked: HashSet<String>,
    sessions: HashMap<String, ActiveSession>,
    events: VecDeque<NativeLanEvent>,
    shutting_down: bool,
}

#[derive(Clone)]
pub struct PeerState {
    inner: Arc<Mutex<InnerState>>,
}

impl Default for PeerState {
    fn default() -> Self {
        Self::new()
    }
}

impl PeerState {
    pub fn new() -> Self {
        let mut identity_secret = [0u8; 32];
        fill_random(&mut identity_secret);
        let identity_pub = x25519_public_key(&identity_secret);
        let fingerprint = compute_fingerprint(&identity_pub);
        Self {
            inner: Arc::new(Mutex::new(InnerState {
                device_id: format!("native-{}", random_hex(6)),
                label: "Native device".to_string(),
                identity_secret,
                identity_pub,
                fingerprint,
                invites: HashMap::new(),
                pending: HashMap::new(),
                trusted: HashMap::new(),
                revoked: HashSet::new(),
                sessions: HashMap::new(),
                events: VecDeque::new(),
                shutting_down: false,
            })),
        }
    }

    pub fn get_identity(&self) -> DeviceIdentity {
        let guard = self.inner.lock().unwrap();
        DeviceIdentity {
            device_id: guard.device_id.clone(),
            label: guard.label.clone(),
            public_key_b64: b64_encode(&guard.identity_pub),
            fingerprint: guard.fingerprint.clone(),
        }
    }

    pub fn create_invite(&self, board_id: String, ttl_ms: u64, host_label: String) -> Result<PairingInvite, String> {
        let listener = TcpListener::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
        let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;

        let invite_id = format!("inv-{}", random_hex(6));
        let room_id = format!("room-{}", random_hex(6));
        let short_code = random_short_code();
        let expires_at = now_ms() + ttl_ms;

        let mut eph_sec = [0u8; 32];
        fill_random(&mut eph_sec);
        let eph_pub = x25519_public_key(&eph_sec);

        let qr_payload = {
            let mut guard = self.inner.lock().unwrap();
            guard.label = host_label;
            let fp = guard.fingerprint.clone();
            guard.invites.insert(
                room_id.clone(),
                ActiveInvite {
                    invite_id: invite_id.clone(),
                    room_id: room_id.clone(),
                    board_id: board_id.clone(),
                    short_code: short_code.clone(),
                    expires_at,
                    consumed: false,
                    failed_attempts: 0,
                    host_ephemeral_secret: eph_sec,
                    host_ephemeral_pub: eph_pub,
                },
            );
            format!(
                "tgb://lan?room={}&port={}&code={}&fp={}&exp={}",
                room_id, local_port, short_code, fp, expires_at
            )
        };

        // Advertise ephemeral room beacon on LAN UDP broadcast (no PII or secrets)
        let state_ref = Arc::clone(&self.inner);
        let beacon_room = room_id.clone();
        let beacon_fp = self.get_identity().fingerprint;
        thread::spawn(move || {
            let _ = advertise_room_beacon(state_ref, beacon_room, local_port, beacon_fp, expires_at);
        });

        // Accept incoming TCP pairing requests for this room
        let accept_state = Arc::clone(&self.inner);
        let accept_room = room_id.clone();
        thread::spawn(move || {
            run_room_listener(accept_state, listener, accept_room, expires_at);
        });

        Ok(PairingInvite {
            invite_id,
            room_id,
            board_id,
            mode: "native-lan".to_string(),
            short_code: Some(short_code),
            qr_payload,
            fingerprint: self.get_identity().fingerprint,
            expires_at,
            single_use: true,
        })
    }

    pub fn accept_request(&self, request_id: &str) -> Result<PeerSession, String> {
        let mut guard = self.inner.lock().unwrap();
        let pending = guard
            .pending
            .remove(request_id)
            .ok_or_else(|| "INVALID_PAYLOAD: unknown request_id".to_string())?;
        if guard.revoked.contains(&pending.request.peer_id) {
            return Err(format!("PEER_REVOKED: {}", pending.request.peer_id));
        }
        let now = now_ms();
        let peer_id = pending.request.peer_id.clone();
        let fingerprint = pending.request.fingerprint.clone();

        guard.trusted.insert(
            peer_id.clone(),
            TrustedPeer {
                peer_id: peer_id.clone(),
                label: pending.request.peer_label,
                fingerprint: fingerprint.clone(),
                public_key_b64: pending.peer_pub_b64,
                paired_at: now,
                last_seen_at: now,
                status: "connected".to_string(),
                mode: "native-lan".to_string(),
                endpoint: Some(pending.endpoint),
            },
        );
        guard.sessions.insert(peer_id.clone(), pending.session);
        guard.events.push_back(NativeLanEvent {
            kind: "peer_state".to_string(),
            peer_id: Some(peer_id.clone()),
            frame: None,
            request: None,
            status: Some("connected".to_string()),
            reason: None,
        });

        spawn_reader_thread(Arc::clone(&self.inner), peer_id.clone());

        Ok(PeerSession {
            peer_id,
            mode: "native-lan".to_string(),
            fingerprint,
            established_at: now,
        })
    }

    pub fn reject_request(&self, request_id: &str, _reason: Option<String>) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(pending) = guard.pending.remove(request_id) {
            let _ = pending.session.stream.shutdown(std::net::Shutdown::Both);
        }
    }

    pub fn send_frame(
        &self,
        peer_id: &str,
        frame_type: String,
        payload_text: Option<String>,
        payload_b64: Option<String>,
    ) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap();
        if guard.revoked.contains(peer_id) {
            return Err(format!("PEER_REVOKED: {}", peer_id));
        }
        let session = guard
            .sessions
            .get_mut(peer_id)
            .ok_or_else(|| format!("SESSION_CLOSED: no active session for {}", peer_id))?;

        session.tx_seq += 1;
        let seq = session.tx_seq;
        let inner = InnerFramePayload {
            frame_type,
            payload_text,
            payload_b64,
            timestamp: now_ms(),
        };
        let plaintext = serde_json::to_vec(&inner).map_err(|e| e.to_string())?;
        let sealed = seal_frame(&session.tx_enc, &session.tx_mac, session.tx_dir, seq, &plaintext);
        let env = EncryptedWireEnvelope {
            seq,
            dir: session.tx_dir,
            ct_b64: b64_encode(&sealed),
        };
        let wire = serde_json::to_vec(&env).map_err(|e| e.to_string())?;
        write_packet(&mut session.stream, &wire)
    }

    pub fn poll_events(&self) -> Vec<NativeLanEvent> {
        let mut guard = self.inner.lock().unwrap();
        guard.events.drain(..).collect()
    }

    pub fn list_trusted(&self) -> Vec<TrustedPeer> {
        let guard = self.inner.lock().unwrap();
        guard.trusted.values().cloned().collect()
    }

    pub fn revoke(&self, peer_id: &str) {
        let mut guard = self.inner.lock().unwrap();
        guard.revoked.insert(peer_id.to_string());
        if let Some(session) = guard.sessions.remove(peer_id) {
            let _ = session.stream.shutdown(std::net::Shutdown::Both);
        }
        if let Some(peer) = guard.trusted.get_mut(peer_id) {
            peer.status = "revoked".to_string();
        }
        guard.events.push_back(NativeLanEvent {
            kind: "peer_state".to_string(),
            peer_id: Some(peer_id.to_string()),
            frame: None,
            request: None,
            status: Some("revoked".to_string()),
            reason: Some("unpaired".to_string()),
        });
    }

    pub fn close_all(&self) {
        let mut guard = self.inner.lock().unwrap();
        guard.shutting_down = true;
        for (_, session) in guard.sessions.drain() {
            let _ = session.stream.shutdown(std::net::Shutdown::Both);
        }
        for (_, pending) in guard.pending.drain() {
            let _ = pending.session.stream.shutdown(std::net::Shutdown::Both);
        }
    }
}

fn advertise_room_beacon(
    state: Arc<Mutex<InnerState>>,
    room_id: String,
    tcp_port: u16,
    fingerprint: String,
    expires_at: u64,
) -> Result<(), String> {
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
    sock.set_broadcast(true).map_err(|e| e.to_string())?;
    let msg = serde_json::json!({
        "roomId": room_id,
        "port": tcp_port,
        "fingerprint": fingerprint,
    })
    .to_string();
    let target = format!("255.255.255.255:{}", LAN_DISCOVERY_PORT);

    while now_ms() < expires_at {
        {
            let guard = state.lock().unwrap();
            if guard.shutting_down {
                break;
            }
            if let Some(inv) = guard.invites.get(&room_id) {
                if inv.consumed {
                    break;
                }
            } else {
                break;
            }
        }
        let _ = sock.send_to(msg.as_bytes(), &target);
        thread::sleep(Duration::from_millis(800));
    }
    Ok(())
}

fn run_room_listener(
    state: Arc<Mutex<InnerState>>,
    listener: TcpListener,
    room_id: String,
    expires_at: u64,
) {
    while now_ms() < expires_at {
        {
            let guard = state.lock().unwrap();
            if guard.shutting_down {
                break;
            }
            if let Some(inv) = guard.invites.get(&room_id) {
                if inv.consumed || inv.failed_attempts >= MAX_FAILED_CODE_ATTEMPTS {
                    break;
                }
            } else {
                break;
            }
        }
        match listener.accept() {
            Ok((mut stream, addr)) => {
                let _ = handle_incoming_handshake(&state, &mut stream, addr, &room_id);
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }
}

fn handle_incoming_handshake(
    state: &Arc<Mutex<InnerState>>,
    stream: &mut TcpStream,
    addr: SocketAddr,
    expected_room: &str,
) -> Result<(), String> {
    let challenge = {
        let guard = state.lock().unwrap();
        let inv = guard
            .invites
            .get(expected_room)
            .ok_or_else(|| "INVITE_EXPIRED".to_string())?;
        ServerChallenge {
            room_id: inv.room_id.clone(),
            host_id: guard.device_id.clone(),
            host_ephemeral_pub: b64_encode(&inv.host_ephemeral_pub),
        }
    };
    write_packet(stream, &serde_json::to_vec(&challenge).map_err(|e| e.to_string())?)?;

    let raw = read_packet(stream)?;
    let hello: HandshakeHello = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    if hello.room_id != expected_room {
        return Err("INVALID_PAYLOAD: room mismatch".to_string());
    }

    let peer_eph_bytes = b64_decode(&hello.peer_ephemeral_pub)?;
    if peer_eph_bytes.len() != 32 {
        return Err("INVALID_PAYLOAD: bad ephemeral key".to_string());
    }
    let mut peer_eph = [0u8; 32];
    peer_eph.copy_from_slice(&peer_eph_bytes);

    let mut guard = state.lock().unwrap();
    if guard.revoked.contains(&hello.peer_id) {
        let ack = HandshakeAck {
            ok: false,
            error: Some("PEER_REVOKED".to_string()),
            request_id: None,
        };
        let _ = write_packet(stream, &serde_json::to_vec(&ack).unwrap_or_default());
        return Err("PEER_REVOKED".to_string());
    }

    let inv = guard
        .invites
        .get_mut(expected_room)
        .ok_or_else(|| "INVITE_EXPIRED".to_string())?;

    let err_code = if now_ms() > inv.expires_at {
        Some("INVITE_EXPIRED")
    } else if inv.consumed {
        Some("INVITE_CONSUMED")
    } else if inv.failed_attempts >= MAX_FAILED_CODE_ATTEMPTS {
        Some("RATE_LIMITED")
    } else {
        None
    };

    if let Some(code) = err_code {
        let ack = HandshakeAck {
            ok: false,
            error: Some(code.to_string()),
            request_id: None,
        };
        let _ = write_packet(stream, &serde_json::to_vec(&ack).unwrap_or_default());
        return Err(code.to_string());
    }

    let shared = x25519(&inv.host_ephemeral_secret, &peer_eph);
    let host_eph_b64 = b64_encode(&inv.host_ephemeral_pub);
    let transcript = format!(
        "{}|{}|{}|{}",
        inv.room_id,
        host_eph_b64,
        hello.peer_ephemeral_pub,
        b64_encode(&shared)
    );
    let pake_key = format!("tgb-pake-v1:{}", normalize_short_code(&inv.short_code));
    let expected_proof = b64_encode(&hmac_sha256(pake_key.as_bytes(), transcript.as_bytes()));

    if !constant_time_eq(expected_proof.as_bytes(), hello.code_proof.as_bytes()) {
        inv.failed_attempts += 1;
        let code = if inv.failed_attempts >= MAX_FAILED_CODE_ATTEMPTS {
            "RATE_LIMITED"
        } else {
            "INVALID_CODE"
        };
        let ack = HandshakeAck {
            ok: false,
            error: Some(code.to_string()),
            request_id: None,
        };
        let _ = write_packet(stream, &serde_json::to_vec(&ack).unwrap_or_default());
        return Err(code.to_string());
    }

    inv.consumed = true;
    let invite_id = inv.invite_id.clone();

    let salt = format!("tgb-session-v1:{}", expected_room);
    let tx_enc = hkdf_sha256(salt.as_bytes(), &shared, b"host->peer:enc");
    let tx_mac = hkdf_sha256(salt.as_bytes(), &shared, b"host->peer:mac");
    let rx_enc = hkdf_sha256(salt.as_bytes(), &shared, b"peer->host:enc");
    let rx_mac = hkdf_sha256(salt.as_bytes(), &shared, b"peer->host:mac");

    let request_id = format!("req-{}", random_hex(6));
    let ack = HandshakeAck {
        ok: true,
        error: None,
        request_id: Some(request_id.clone()),
    };
    write_packet(stream, &serde_json::to_vec(&ack).map_err(|e| e.to_string())?)?;

    let peer_pub_bytes = b64_decode(&hello.peer_identity_pub)?;
    let mut fp_arr = [0u8; 32];
    let copy_len = peer_pub_bytes.len().min(32);
    fp_arr[..copy_len].copy_from_slice(&peer_pub_bytes[..copy_len]);
    let fingerprint = compute_fingerprint(&fp_arr);

    let request = PendingJoinRequest {
        request_id: request_id.clone(),
        invite_id,
        room_id: expected_room.to_string(),
        peer_id: hello.peer_id,
        peer_label: hello.peer_label,
        fingerprint,
        received_at: now_ms(),
    };

    let cloned_stream = stream.try_clone().map_err(|e| e.to_string())?;
    guard.pending.insert(
        request_id,
        PendingConnection {
            request: request.clone(),
            peer_pub_b64: hello.peer_identity_pub,
            endpoint: addr.to_string(),
            session: ActiveSession {
                stream: cloned_stream,
                tx_enc,
                tx_mac,
                rx_enc,
                rx_mac,
                tx_dir: 1,
                rx_dir: 2,
                tx_seq: 0,
                replay_guard: ReplayGuard::default(),
            },
        },
    );
    guard.events.push_back(NativeLanEvent {
        kind: "pending_request".to_string(),
        peer_id: None,
        frame: None,
        request: Some(request),
        status: None,
        reason: None,
    });
    Ok(())
}

fn spawn_reader_thread(state: Arc<Mutex<InnerState>>, peer_id: String) {
    thread::spawn(move || {
        let mut stream_opt = {
            let guard = state.lock().unwrap();
            guard
                .sessions
                .get(&peer_id)
                .and_then(|s| s.stream.try_clone().ok())
        };
        let Some(ref mut stream) = stream_opt else {
            return;
        };
        loop {
            let pkt = match read_packet(stream) {
                Ok(p) => p,
                Err(_) => break,
            };
            let env: EncryptedWireEnvelope = match serde_json::from_slice(&pkt) {
                Ok(e) => e,
                Err(_) => continue,
            };
            let mut guard = state.lock().unwrap();
            if guard.revoked.contains(&peer_id) {
                break;
            }
            let Some(session) = guard.sessions.get_mut(&peer_id) else {
                break;
            };
            if env.dir != session.rx_dir {
                continue;
            }
            if session.replay_guard.check_and_mark(env.seq).is_err() {
                continue;
            }
            let Ok(sealed) = b64_decode(&env.ct_b64) else {
                continue;
            };
            let Ok(pt) = open_frame(&session.rx_enc, &session.rx_mac, session.rx_dir, env.seq, &sealed) else {
                continue;
            };
            let Ok(inner) = serde_json::from_slice::<InnerFramePayload>(&pt) else {
                continue;
            };
            guard.events.push_back(NativeLanEvent {
                kind: "frame".to_string(),
                peer_id: Some(peer_id.clone()),
                frame: Some(NativeFrameDto {
                    frame_type: inner.frame_type,
                    payload_text: inner.payload_text,
                    payload_b64: inner.payload_b64,
                    seq: env.seq,
                    timestamp: inner.timestamp,
                }),
                request: None,
                status: None,
                reason: None,
            });
        }
    });
}

// --- Tauri v2 Commands ---

#[tauri::command]
pub fn peer_get_identity(state: tauri::State<'_, PeerState>) -> DeviceIdentity {
    state.get_identity()
}

#[tauri::command]
pub fn peer_create_invite(
    state: tauri::State<'_, PeerState>,
    board_id: String,
    ttl_ms: u64,
    host_label: String,
) -> Result<PairingInvite, String> {
    state.create_invite(board_id, ttl_ms, host_label)
}

#[tauri::command]
pub fn peer_discover_rooms(timeout_ms: u64) -> Result<Vec<DiscoveredRoom>, String> {
    let sock = UdpSocket::bind(("0.0.0.0", LAN_DISCOVERY_PORT)).map_err(|e| e.to_string())?;
    sock.set_read_timeout(Some(Duration::from_millis(200)))
        .map_err(|e| e.to_string())?;
    let deadline = now_ms() + timeout_ms;
    let mut rooms: HashMap<String, DiscoveredRoom> = HashMap::new();
    let mut buf = [0u8; 1024];

    while now_ms() < deadline {
        if let Ok((len, src)) = sock.recv_from(&mut buf) {
            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&buf[..len]) {
                if let (Some(room_id), Some(port), Some(fp)) = (
                    val.get("roomId").and_then(|v| v.as_str()),
                    val.get("port").and_then(|v| v.as_u64()),
                    val.get("fingerprint").and_then(|v| v.as_str()),
                ) {
                    rooms.insert(
                        room_id.to_string(),
                        DiscoveredRoom {
                            room_id: room_id.to_string(),
                            endpoint: format!("{}:{}", src.ip(), port),
                            fingerprint: fp.to_string(),
                            discovered_at: now_ms(),
                        },
                    );
                }
            }
        }
    }
    Ok(rooms.into_values().collect())
}

#[tauri::command]
pub fn peer_join_room(
    state: tauri::State<'_, PeerState>,
    qr_payload: Option<String>,
    short_code: Option<String>,
    room_id: Option<String>,
    endpoint: Option<String>,
    peer_label: String,
) -> Result<JoinSession, String> {
    let (target_room, target_endpoint, code) = if let Some(qr) = qr_payload {
        let query = qr
            .strip_prefix("tgb://lan?")
            .ok_or_else(|| "INVALID_PAYLOAD: invalid QR URI".to_string())?;
        let mut r = None;
        let mut p = None;
        let mut c = None;
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                match k {
                    "room" => r = Some(v.to_string()),
                    "port" => p = Some(v.to_string()),
                    "code" => c = Some(v.to_string()),
                    _ => {}
                }
            }
        }
        let host = endpoint.unwrap_or_else(|| "127.0.0.1".to_string());
        let port = p.ok_or_else(|| "INVALID_PAYLOAD: missing port".to_string())?;
        (
            r.ok_or_else(|| "INVALID_PAYLOAD: missing room".to_string())?,
            format!("{}:{}", host, port),
            c.ok_or_else(|| "INVALID_PAYLOAD: missing code".to_string())?,
        )
    } else {
        (
            room_id.ok_or_else(|| "INVALID_PAYLOAD: missing roomId".to_string())?,
            endpoint.ok_or_else(|| "INVALID_PAYLOAD: missing endpoint".to_string())?,
            short_code.ok_or_else(|| "INVALID_PAYLOAD: missing shortCode".to_string())?,
        )
    };

    let mut stream = TcpStream::connect(&target_endpoint).map_err(|e| e.to_string())?;
    let challenge_raw = read_packet(&mut stream)?;
    let challenge: ServerChallenge =
        serde_json::from_slice(&challenge_raw).map_err(|e| e.to_string())?;

    let host_eph_vec = b64_decode(&challenge.host_ephemeral_pub)?;
    if host_eph_vec.len() != 32 {
        return Err("INVALID_PAYLOAD: bad host ephemeral key".to_string());
    }
    let mut host_eph = [0u8; 32];
    host_eph.copy_from_slice(&host_eph_vec);

    let mut eph_sec = [0u8; 32];
    fill_random(&mut eph_sec);
    let eph_pub = x25519_public_key(&eph_sec);
    let eph_pub_b64 = b64_encode(&eph_pub);
    let identity = state.get_identity();

    let shared = x25519(&eph_sec, &host_eph);
    let transcript = format!(
        "{}|{}|{}|{}",
        target_room,
        challenge.host_ephemeral_pub,
        eph_pub_b64,
        b64_encode(&shared)
    );
    let pake_key = format!("tgb-pake-v1:{}", normalize_short_code(&code));
    let code_proof = b64_encode(&hmac_sha256(pake_key.as_bytes(), transcript.as_bytes()));

    let hello = HandshakeHello {
        room_id: target_room.clone(),
        peer_id: identity.device_id.clone(),
        peer_label,
        peer_identity_pub: identity.public_key_b64.clone(),
        peer_ephemeral_pub: eph_pub_b64,
        code_proof,
    };
    write_packet(&mut stream, &serde_json::to_vec(&hello).map_err(|e| e.to_string())?)?;
    let ack_raw = read_packet(&mut stream)?;
    let ack: HandshakeAck = serde_json::from_slice(&ack_raw).map_err(|e| e.to_string())?;
    if !ack.ok {
        return Err(ack.error.unwrap_or_else(|| "HOST_REJECTED".to_string()));
    }

    let host_id = challenge.host_id;
    let salt = format!("tgb-session-v1:{}", target_room);
    let tx_enc = hkdf_sha256(salt.as_bytes(), &shared, b"peer->host:enc");
    let tx_mac = hkdf_sha256(salt.as_bytes(), &shared, b"peer->host:mac");
    let rx_enc = hkdf_sha256(salt.as_bytes(), &shared, b"host->peer:enc");
    let rx_mac = hkdf_sha256(salt.as_bytes(), &shared, b"host->peer:mac");

    {
        let mut guard = state.inner.lock().unwrap();
        guard.sessions.insert(
            host_id.clone(),
            ActiveSession {
                stream,
                tx_enc,
                tx_mac,
                rx_enc,
                rx_mac,
                tx_dir: 2,
                rx_dir: 1,
                tx_seq: 0,
                replay_guard: ReplayGuard::default(),
            },
        );
    }
    spawn_reader_thread(Arc::clone(&state.inner), host_id.clone());

    Ok(JoinSession {
        request_id: ack.request_id.unwrap_or_default(),
        invite_id: target_room.clone(),
        room_id: target_room,
        mode: "native-lan".to_string(),
        fingerprint: compute_fingerprint(&host_eph),
        status: "pending_approval".to_string(),
        peer_id: Some(host_id),
    })
}

#[tauri::command]
pub fn peer_accept_request(
    state: tauri::State<'_, PeerState>,
    request_id: String,
) -> Result<PeerSession, String> {
    state.accept_request(&request_id)
}

#[tauri::command]
pub fn peer_reject_request(
    state: tauri::State<'_, PeerState>,
    request_id: String,
    reason: Option<String>,
) {
    state.reject_request(&request_id, reason);
}

#[tauri::command]
pub fn peer_send_frame(
    state: tauri::State<'_, PeerState>,
    peer_id: String,
    frame_type: String,
    payload_text: Option<String>,
    payload_b64: Option<String>,
) -> Result<(), String> {
    state.send_frame(&peer_id, frame_type, payload_text, payload_b64)
}

#[tauri::command]
pub fn peer_poll_events(state: tauri::State<'_, PeerState>) -> Vec<NativeLanEvent> {
    state.poll_events()
}

#[tauri::command]
pub fn peer_list_trusted(state: tauri::State<'_, PeerState>) -> Vec<TrustedPeer> {
    state.list_trusted()
}

#[tauri::command]
pub fn peer_revoke(state: tauri::State<'_, PeerState>, peer_id: String) {
    state.revoke(&peer_id);
}

#[tauri::command]
pub fn peer_reconnect(
    state: tauri::State<'_, PeerState>,
    peer_id: String,
) -> Result<PeerSession, String> {
    let guard = state.inner.lock().unwrap();
    if guard.revoked.contains(&peer_id) {
        return Err(format!("PEER_REVOKED: {}", peer_id));
    }
    let peer = guard
        .trusted
        .get(&peer_id)
        .ok_or_else(|| format!("UNTRUSTED_PEER: {}", peer_id))?;
    if !guard.sessions.contains_key(&peer_id) {
        return Err(format!("SESSION_CLOSED: peer {} is disconnected", peer_id));
    }
    Ok(PeerSession {
        peer_id,
        mode: "native-lan".to_string(),
        fingerprint: peer.fingerprint.clone(),
        established_at: now_ms(),
    })
}

#[tauri::command]
pub fn peer_close_all(state: tauri::State<'_, PeerState>) {
    state.close_all();
}
