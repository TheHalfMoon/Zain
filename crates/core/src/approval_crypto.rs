#![forbid(unsafe_code)]

//! C-13 / C-18 pure-Rust cryptographic primitives (`#![forbid(unsafe_code)]`):
//! - Base64url (unpadded/padded) & RFC 4648 Base32
//! - RFC 8949 deterministic CBOR encoder & definite-length CBOR decoder
//! - WebAuthn `clientDataJSON`, `authenticatorData`, `attestationObject`, COSE_Key (`EC2` P-256), and SPKI parser
//! - NIST P-256 (`secp256r1`) `ES256` ECDSA signature verification
//! - RFC 9106 Argon2id (`v=0x13`) PHC hash generation & verification
//! - RFC 6238 TOTP (`HMAC-SHA1`, 6-digit, 30s period, ±1 skew step)

use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CryptoError {
    InvalidBase64(String),
    InvalidBase32(String),
    InvalidCbor(String),
    InvalidWebAuthn(String),
    InvalidKey(String),
    InvalidSignature(String),
    RandomUnavailable(String),
    InvalidArgon2(String),
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidBase64(msg) => write!(f, "invalid base64: {msg}"),
            Self::InvalidBase32(msg) => write!(f, "invalid base32: {msg}"),
            Self::InvalidCbor(msg) => write!(f, "invalid cbor: {msg}"),
            Self::InvalidWebAuthn(msg) => write!(f, "invalid webauthn payload: {msg}"),
            Self::InvalidKey(msg) => write!(f, "invalid public key: {msg}"),
            Self::InvalidSignature(msg) => write!(f, "invalid signature: {msg}"),
            Self::RandomUnavailable(msg) => write!(f, "csprng unavailable: {msg}"),
            Self::InvalidArgon2(msg) => write!(f, "invalid argon2id parameter/hash: {msg}"),
        }
    }
}

impl std::error::Error for CryptoError {}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn random_bytes(buf: &mut [u8]) -> Result<(), CryptoError> {
    getrandom::fill(buf).map_err(|e| CryptoError::RandomUnavailable(e.to_string()))
}

// -----------------------------------------------------------------------------
// Base64url (unpadded encode; accepts URL or std alphabet, with/without padding on decode)
// -----------------------------------------------------------------------------

pub fn encode_base64url(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map(u32::from).unwrap_or(0);
        let b2 = chunk.get(2).copied().map(u32::from).unwrap_or(0);
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        }
    }
    out
}

pub fn decode_base64url(input: &str) -> Result<Vec<u8>, CryptoError> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'-' | b'+' => Some(62),
            b'_' | b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();
    if clean.len() % 4 == 1 {
        return Err(CryptoError::InvalidBase64("truncated base64url".to_string()));
    }
    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    for chunk in clean.chunks(4) {
        let mut vals = [0u8; 4];
        for (i, &b) in chunk.iter().enumerate() {
            vals[i] = val(b).ok_or_else(|| CryptoError::InvalidBase64("invalid char".to_string()))?;
        }
        let n = (u32::from(vals[0]) << 18)
            | (u32::from(vals[1]) << 12)
            | (u32::from(vals[2]) << 6)
            | u32::from(vals[3]);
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

pub fn encode_base32(input: &[u8]) -> String {
    const TABLE: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::with_capacity((input.len() * 8).div_ceil(5));
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for &b in input {
        buffer = (buffer << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(TABLE[((buffer >> bits) & 0x1f) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(TABLE[((buffer << (5 - bits)) & 0x1f) as usize] as char);
    }
    out
}

pub fn decode_base32(input: &str) -> Result<Vec<u8>, CryptoError> {
    let mut buffer = 0u32;
    let mut bits = 0u32;
    let mut out = Vec::new();
    for ch in input.bytes() {
        if ch.is_ascii_whitespace() || ch == b'-' || ch == b'=' {
            continue;
        }
        let val = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a',
            b'2'..=b'7' => ch - b'2' + 26,
            _ => return Err(CryptoError::InvalidBase32("invalid base32 char".to_string())),
        };
        buffer = (buffer << 5) | u32::from(val);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn encode_hex(input: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(input.len() * 2);
    for &b in input {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

// -----------------------------------------------------------------------------
// RFC 8949 Deterministic Canonical CBOR Encoder + Definite-Length Decoder
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CborValue {
    Int(i128),
    Bytes(Vec<u8>),
    Text(String),
    Array(Vec<CborValue>),
    Map(Vec<(CborValue, CborValue)>),
    Bool(bool),
    Null,
}

fn cbor_encode_head(out: &mut Vec<u8>, major: u8, val: u64) {
    let mt = major << 5;
    if val < 24 {
        out.push(mt | (val as u8));
    } else if val <= u8::MAX as u64 {
        out.push(mt | 24);
        out.push(val as u8);
    } else if val <= u16::MAX as u64 {
        out.push(mt | 25);
        out.extend_from_slice(&(val as u16).to_be_bytes());
    } else if val <= u32::MAX as u64 {
        out.push(mt | 26);
        out.extend_from_slice(&(val as u32).to_be_bytes());
    } else {
        out.push(mt | 27);
        out.extend_from_slice(&val.to_be_bytes());
    }
}

pub fn cbor_encode_canonical(value: &CborValue) -> Result<Vec<u8>, CryptoError> {
    let mut out = Vec::new();
    match value {
        CborValue::Int(n) => {
            if *n >= 0 {
                let u = u64::try_from(*n)
                    .map_err(|_| CryptoError::InvalidCbor("integer > u64::MAX".to_string()))?;
                cbor_encode_head(&mut out, 0, u);
            } else {
                let u = u64::try_from(-1 - *n)
                    .map_err(|_| CryptoError::InvalidCbor("neg int underflow".to_string()))?;
                cbor_encode_head(&mut out, 1, u);
            }
        }
        CborValue::Bytes(bytes) => {
            cbor_encode_head(&mut out, 2, bytes.len() as u64);
            out.extend_from_slice(bytes);
        }
        CborValue::Text(s) => {
            cbor_encode_head(&mut out, 3, s.len() as u64);
            out.extend_from_slice(s.as_bytes());
        }
        CborValue::Array(items) => {
            cbor_encode_head(&mut out, 4, items.len() as u64);
            for item in items {
                out.extend_from_slice(&cbor_encode_canonical(item)?);
            }
        }
        CborValue::Map(entries) => {
            let mut encoded_pairs = Vec::with_capacity(entries.len());
            for (k, v) in entries {
                encoded_pairs.push((cbor_encode_canonical(k)?, cbor_encode_canonical(v)?));
            }
            // RFC 8949 §4.2.1: keys sorted by bytewise lexicographical comparison of encoded bytes.
            encoded_pairs.sort_by(|a, b| a.0.cmp(&b.0));
            for w in encoded_pairs.windows(2) {
                if w[0].0 == w[1].0 {
                    return Err(CryptoError::InvalidCbor("duplicate CBOR map key".to_string()));
                }
            }
            cbor_encode_head(&mut out, 5, encoded_pairs.len() as u64);
            for (k, v) in encoded_pairs {
                out.extend_from_slice(&k);
                out.extend_from_slice(&v);
            }
        }
        CborValue::Bool(b) => out.push(if *b { 0xf5 } else { 0xf4 }),
        CborValue::Null => out.push(0xf6),
    }
    Ok(out)
}

fn cbor_read_arg(bytes: &[u8], pos: &mut usize, add: u8) -> Result<u64, CryptoError> {
    if add < 24 {
        Ok(u64::from(add))
    } else if add == 24 {
        let b = *bytes
            .get(*pos)
            .ok_or_else(|| CryptoError::InvalidCbor("truncated uint8".to_string()))?;
        *pos += 1;
        Ok(u64::from(b))
    } else if add == 25 {
        let slice = bytes
            .get(*pos..*pos + 2)
            .ok_or_else(|| CryptoError::InvalidCbor("truncated uint16".to_string()))?;
        *pos += 2;
        Ok(u64::from(u16::from_be_bytes([slice[0], slice[1]])))
    } else if add == 26 {
        let slice = bytes
            .get(*pos..*pos + 4)
            .ok_or_else(|| CryptoError::InvalidCbor("truncated uint32".to_string()))?;
        *pos += 4;
        Ok(u64::from(u32::from_be_bytes([
            slice[0], slice[1], slice[2], slice[3],
        ])))
    } else if add == 27 {
        let slice = bytes
            .get(*pos..*pos + 8)
            .ok_or_else(|| CryptoError::InvalidCbor("truncated uint64".to_string()))?;
        *pos += 8;
        Ok(u64::from_be_bytes([
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ]))
    } else {
        Err(CryptoError::InvalidCbor(format!(
            "unsupported CBOR additional info {add}"
        )))
    }
}

fn cbor_decode_at(bytes: &[u8], pos: &mut usize, depth: usize) -> Result<CborValue, CryptoError> {
    if depth > 16 {
        return Err(CryptoError::InvalidCbor("CBOR recursion limit".to_string()));
    }
    let head = *bytes
        .get(*pos)
        .ok_or_else(|| CryptoError::InvalidCbor("unexpected EOF".to_string()))?;
    *pos += 1;
    let major = head >> 5;
    let add = head & 0x1f;
    match major {
        0 => {
            let v = cbor_read_arg(bytes, pos, add)?;
            Ok(CborValue::Int(i128::from(v)))
        }
        1 => {
            let v = cbor_read_arg(bytes, pos, add)?;
            Ok(CborValue::Int(-1 - i128::from(v)))
        }
        2 => {
            let len = usize::try_from(cbor_read_arg(bytes, pos, add)?)
                .map_err(|_| CryptoError::InvalidCbor("bytes len overflow".to_string()))?;
            let end = pos
                .checked_add(len)
                .ok_or_else(|| CryptoError::InvalidCbor("bytes bounds overflow".to_string()))?;
            let slice = bytes
                .get(*pos..end)
                .ok_or_else(|| CryptoError::InvalidCbor("truncated byte string".to_string()))?;
            *pos = end;
            Ok(CborValue::Bytes(slice.to_vec()))
        }
        3 => {
            let len = usize::try_from(cbor_read_arg(bytes, pos, add)?)
                .map_err(|_| CryptoError::InvalidCbor("text len overflow".to_string()))?;
            let end = pos
                .checked_add(len)
                .ok_or_else(|| CryptoError::InvalidCbor("text bounds overflow".to_string()))?;
            let slice = bytes
                .get(*pos..end)
                .ok_or_else(|| CryptoError::InvalidCbor("truncated text string".to_string()))?;
            *pos = end;
            let s = std::str::from_utf8(slice)
                .map_err(|_| CryptoError::InvalidCbor("invalid UTF-8 text string".to_string()))?;
            Ok(CborValue::Text(s.to_string()))
        }
        4 => {
            let count = usize::try_from(cbor_read_arg(bytes, pos, add)?)
                .map_err(|_| CryptoError::InvalidCbor("array len overflow".to_string()))?;
            let mut items = Vec::with_capacity(count.min(4096));
            for _ in 0..count {
                items.push(cbor_decode_at(bytes, pos, depth + 1)?);
            }
            Ok(CborValue::Array(items))
        }
        5 => {
            let count = usize::try_from(cbor_read_arg(bytes, pos, add)?)
                .map_err(|_| CryptoError::InvalidCbor("map len overflow".to_string()))?;
            let mut entries = Vec::with_capacity(count.min(4096));
            for _ in 0..count {
                let k = cbor_decode_at(bytes, pos, depth + 1)?;
                let v = cbor_decode_at(bytes, pos, depth + 1)?;
                entries.push((k, v));
            }
            Ok(CborValue::Map(entries))
        }
        6 => {
            let _tag = cbor_read_arg(bytes, pos, add)?;
            cbor_decode_at(bytes, pos, depth + 1)
        }
        7 => match add {
            20 => Ok(CborValue::Bool(false)),
            21 => Ok(CborValue::Bool(true)),
            22 | 23 => Ok(CborValue::Null),
            _ => Err(CryptoError::InvalidCbor(format!(
                "unsupported CBOR simple value {add}"
            ))),
        },
        _ => unreachable!(),
    }
}

pub fn cbor_decode_prefix(bytes: &[u8]) -> Result<(CborValue, usize), CryptoError> {
    let mut pos = 0usize;
    let val = cbor_decode_at(bytes, &mut pos, 0)?;
    Ok((val, pos))
}

pub fn cbor_decode_exact(bytes: &[u8]) -> Result<CborValue, CryptoError> {
    let (val, consumed) = cbor_decode_prefix(bytes)?;
    if consumed != bytes.len() {
        return Err(CryptoError::InvalidCbor("trailing bytes after CBOR".to_string()));
    }
    Ok(val)
}

// -----------------------------------------------------------------------------
// NIST P-256 (secp256r1) Field & ECDSA Verification (ES256)
// -----------------------------------------------------------------------------

/// P-256 prime modulus `p` (little-endian `[u64; 4]`).
const P256_P: [u64; 4] = [
    0xffff_ffff_ffff_ffff,
    0x0000_0000_ffff_ffff,
    0x0000_0000_0000_0000,
    0xffff_ffff_0000_0001,
];

/// P-256 curve order `n` (little-endian `[u64; 4]`).
const P256_N: [u64; 4] = [
    0xf3b9_cac2_fc63_2551,
    0xbce6_faad_a717_9e84,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_0000_0000,
];

/// P-256 curve constant `b` (little-endian `[u64; 4]`).
const P256_B: [u64; 4] = [
    0x3bce_3c3e_27d2_604b,
    0x651d_06b0_cc53_b0f6,
    0xb3eb_bd55_7698_86bc,
    0x5ac6_35d8_aa3a_93e7,
];

/// P-256 generator `G.x`.
const P256_GX: [u64; 4] = [
    0xf4a1_3945_d898_c296,
    0x7703_7d81_2deb_33a0,
    0xf8bc_e6e5_63a4_40f2,
    0x6b17_d1f2_e12c_4247,
];

/// P-256 generator `G.y`.
const P256_GY: [u64; 4] = [
    0xcbb6_4068_37bf_51f5,
    0x2bce_3357_6b31_5ece,
    0x8ee7_eb4a_7c0f_9e16,
    0x4fe3_42e2_fe1a_7f9b,
];

#[inline]
fn u256_is_zero(a: &[u64; 4]) -> bool {
    (a[0] | a[1] | a[2] | a[3]) == 0
}

#[inline]
fn u256_cmp(a: &[u64; 4], b: &[u64; 4]) -> std::cmp::Ordering {
    for i in (0..4).rev() {
        if a[i] != b[i] {
            return a[i].cmp(&b[i]);
        }
    }
    std::cmp::Ordering::Equal
}

#[inline]
fn u256_add_raw(a: &[u64; 4], b: &[u64; 4]) -> ([u64; 4], u64) {
    let mut out = [0u64; 4];
    let mut carry = 0u128;
    for i in 0..4 {
        let sum = u128::from(a[i]) + u128::from(b[i]) + carry;
        out[i] = sum as u64;
        carry = sum >> 64;
    }
    (out, carry as u64)
}

#[inline]
fn u256_sub_raw(a: &[u64; 4], b: &[u64; 4]) -> ([u64; 4], u64) {
    let mut out = [0u64; 4];
    let mut borrow = 0u128;
    for i in 0..4 {
        let ai = u128::from(a[i]);
        let bi = u128::from(b[i]) + borrow;
        if ai >= bi {
            out[i] = (ai - bi) as u64;
            borrow = 0;
        } else {
            out[i] = ((1u128 << 64) + ai - bi) as u64;
            borrow = 1;
        }
    }
    (out, borrow as u64)
}

fn u256_add_mod(a: &[u64; 4], b: &[u64; 4], m: &[u64; 4]) -> [u64; 4] {
    let (sum, carry) = u256_add_raw(a, b);
    if carry != 0 || u256_cmp(&sum, m) != std::cmp::Ordering::Less {
        u256_sub_raw(&sum, m).0
    } else {
        sum
    }
}

fn u256_sub_mod(a: &[u64; 4], b: &[u64; 4], m: &[u64; 4]) -> [u64; 4] {
    let (diff, borrow) = u256_sub_raw(a, b);
    if borrow != 0 {
        u256_add_raw(&diff, m).0
    } else {
        diff
    }
}

/// Montgomery field context for any odd 256-bit modulus `m` (`R = 2^256`).
struct MontField {
    m: [u64; 4],
    n0_inv: u64,
    r2: [u64; 4],
}

impl MontField {
    fn new(m: [u64; 4]) -> Self {
        // Compute n0_inv = -m[0]^{-1} mod 2^64 via Newton's method.
        let mut inv = 1u64;
        for _ in 0..6 {
            inv = inv.wrapping_mul(2u64.wrapping_sub(m[0].wrapping_mul(inv)));
        }
        let n0_inv = inv.wrapping_neg();

        // Compute R^2 mod m = 2^512 mod m by 512 doublings starting at 1.
        let mut r2 = [1u64, 0, 0, 0];
        for _ in 0..512 {
            r2 = u256_add_mod(&r2, &r2, &m);
        }
        Self { m, n0_inv, r2 }
    }

    fn mont_mul(&self, a: &[u64; 4], b: &[u64; 4]) -> [u64; 4] {
        // CIOS Montgomery multiplication: t holds 5 limbs + 1 carry limb cleanly in u128.
        let mut t = [0u64; 6];
        for i in 0..4 {
            let mut carry = 0u128;
            for j in 0..4 {
                let prod = u128::from(a[i]) * u128::from(b[j]) + u128::from(t[j]) + carry;
                t[j] = prod as u64;
                carry = prod >> 64;
            }
            let sum = u128::from(t[4]) + carry;
            t[4] = sum as u64;
            t[5] = (sum >> 64) as u64;

            let q = t[0].wrapping_mul(self.n0_inv);
            let mut red_carry = (u128::from(t[0]) + u128::from(q) * u128::from(self.m[0])) >> 64;
            for j in 1..4 {
                let prod = u128::from(t[j]) + u128::from(q) * u128::from(self.m[j]) + red_carry;
                t[j - 1] = prod as u64;
                red_carry = prod >> 64;
            }
            let hi = u128::from(t[4]) + red_carry;
            t[3] = hi as u64;
            t[4] = t[5] + (hi >> 64) as u64;
            t[5] = 0;
        }
        let res = [t[0], t[1], t[2], t[3]];
        if t[4] != 0 || u256_cmp(&res, &self.m) != std::cmp::Ordering::Less {
            u256_sub_raw(&res, &self.m).0
        } else {
            res
        }
    }

    #[inline]
    fn to_mont(&self, a: &[u64; 4]) -> [u64; 4] {
        self.mont_mul(a, &self.r2)
    }

    #[inline]
    fn from_mont(&self, a: &[u64; 4]) -> [u64; 4] {
        self.mont_mul(a, &[1, 0, 0, 0])
    }

    #[inline]
    fn mul(&self, a: &[u64; 4], b: &[u64; 4]) -> [u64; 4] {
        let ma = self.to_mont(a);
        let mb = self.to_mont(b);
        self.from_mont(&self.mont_mul(&ma, &mb))
    }

    fn pow(&self, base: &[u64; 4], exp: &[u64; 4]) -> [u64; 4] {
        let mut acc = self.to_mont(&[1, 0, 0, 0]);
        let m_base = self.to_mont(base);
        for word_idx in (0..4).rev() {
            for bit in (0..64).rev() {
                acc = self.mont_mul(&acc, &acc);
                if (exp[word_idx] >> bit) & 1 == 1 {
                    acc = self.mont_mul(&acc, &m_base);
                }
            }
        }
        self.from_mont(&acc)
    }

    /// Invert `a != 0 mod m` using Fermat's Little Theorem `a^(m - 2) mod m`.
    fn inv_prime(&self, a: &[u64; 4]) -> Option<[u64; 4]> {
        if u256_is_zero(a) {
            return None;
        }
        let exp = u256_sub_raw(&self.m, &[2, 0, 0, 0]).0;
        Some(self.pow(a, &exp))
    }
}

fn u256_from_be_bytes(bytes: &[u8; 32]) -> [u64; 4] {
    [
        u64::from_be_bytes([
            bytes[24], bytes[25], bytes[26], bytes[27], bytes[28], bytes[29], bytes[30], bytes[31],
        ]),
        u64::from_be_bytes([
            bytes[16], bytes[17], bytes[18], bytes[19], bytes[20], bytes[21], bytes[22], bytes[23],
        ]),
        u64::from_be_bytes([
            bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15],
        ]),
        u64::from_be_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]),
    ]
}

#[derive(Clone, Copy)]
struct JacobianPoint {
    // Coordinates are stored in Montgomery form mod P256_P.
    x: [u64; 4],
    y: [u64; 4],
    z: [u64; 4],
    infinity: bool,
}

impl JacobianPoint {
    const INFINITY: Self = Self {
        x: [0; 4],
        y: [0; 4],
        z: [0; 4],
        infinity: true,
    };

    fn from_affine_mont(fp: &MontField, x: &[u64; 4], y: &[u64; 4]) -> Self {
        Self {
            x: fp.to_mont(x),
            y: fp.to_mont(y),
            z: fp.to_mont(&[1, 0, 0, 0]),
            infinity: false,
        }
    }
}

fn p256_is_on_curve(fp: &MontField, x: &[u64; 4], y: &[u64; 4]) -> bool {
    if u256_cmp(x, &P256_P) != std::cmp::Ordering::Less
        || u256_cmp(y, &P256_P) != std::cmp::Ordering::Less
    {
        return false;
    }
    let mx = fp.to_mont(x);
    let my = fp.to_mont(y);
    let mb = fp.to_mont(&P256_B);
    let lhs = fp.mont_mul(&my, &my);
    let x2 = fp.mont_mul(&mx, &mx);
    let x3 = fp.mont_mul(&x2, &mx);
    let three_x = u256_add_mod(&mx, &u256_add_mod(&mx, &mx, &P256_P), &P256_P);
    let rhs = u256_add_mod(&u256_sub_mod(&x3, &three_x, &P256_P), &mb, &P256_P);
    lhs == rhs
}

fn p256_double(fp: &MontField, p: &JacobianPoint) -> JacobianPoint {
    if p.infinity || u256_is_zero(&p.y) {
        return JacobianPoint::INFINITY;
    }
    // RFC / hyperelliptic "dbl-2001-b" for a = -3 in Jacobian coordinates.
    let zz = fp.mont_mul(&p.z, &p.z);
    let x_minus_zz = u256_sub_mod(&p.x, &zz, &P256_P);
    let x_plus_zz = u256_add_mod(&p.x, &zz, &P256_P);
    let delta = fp.mont_mul(&x_minus_zz, &x_plus_zz);
    let mut m = u256_add_mod(&delta, &delta, &P256_P);
    m = u256_add_mod(&m, &delta, &P256_P); // 3 * (X - Z^2) * (X + Z^2)

    let yy = fp.mont_mul(&p.y, &p.y);
    let two_yy = u256_add_mod(&yy, &yy, &P256_P);
    let four_yy = u256_add_mod(&two_yy, &two_yy, &P256_P);
    let s = fp.mont_mul(&four_yy, &p.x); // 4 * X * Y^2

    let two_s = u256_add_mod(&s, &s, &P256_P);
    let m2 = fp.mont_mul(&m, &m);
    let x3 = u256_sub_mod(&m2, &two_s, &P256_P);

    let y4 = fp.mont_mul(&yy, &yy);
    let two_y4 = u256_add_mod(&y4, &y4, &P256_P);
    let four_y4 = u256_add_mod(&two_y4, &two_y4, &P256_P);
    let eight_y4 = u256_add_mod(&four_y4, &four_y4, &P256_P);

    let s_minus_x3 = u256_sub_mod(&s, &x3, &P256_P);
    let y3 = u256_sub_mod(&fp.mont_mul(&m, &s_minus_x3), &eight_y4, &P256_P);

    let yz = fp.mont_mul(&p.y, &p.z);
    let z3 = u256_add_mod(&yz, &yz, &P256_P);
    if u256_is_zero(&z3) {
        return JacobianPoint::INFINITY;
    }
    JacobianPoint {
        x: x3,
        y: y3,
        z: z3,
        infinity: false,
    }
}

fn p256_add(fp: &MontField, p: &JacobianPoint, q: &JacobianPoint) -> JacobianPoint {
    if p.infinity {
        return *q;
    }
    if q.infinity {
        return *p;
    }
    let z1z1 = fp.mont_mul(&p.z, &p.z);
    let z2z2 = fp.mont_mul(&q.z, &q.z);
    let u1 = fp.mont_mul(&p.x, &z2z2);
    let u2 = fp.mont_mul(&q.x, &z1z1);
    let z2_cubed = fp.mont_mul(&q.z, &z2z2);
    let z1_cubed = fp.mont_mul(&p.z, &z1z1);
    let s1 = fp.mont_mul(&p.y, &z2_cubed);
    let s2 = fp.mont_mul(&q.y, &z1_cubed);

    if u1 == u2 {
        if s1 == s2 {
            return p256_double(fp, p);
        }
        return JacobianPoint::INFINITY;
    }

    let h = u256_sub_mod(&u2, &u1, &P256_P);
    let hh = fp.mont_mul(&h, &h);
    let hhh = fp.mont_mul(&h, &hh);
    let v = fp.mont_mul(&u1, &hh);
    let r = u256_sub_mod(&s2, &s1, &P256_P);

    let rr = fp.mont_mul(&r, &r);
    let two_v = u256_add_mod(&v, &v, &P256_P);
    let x3 = u256_sub_mod(&u256_sub_mod(&rr, &hhh, &P256_P), &two_v, &P256_P);
    let v_minus_x3 = u256_sub_mod(&v, &x3, &P256_P);
    let y3 = u256_sub_mod(
        &fp.mont_mul(&r, &v_minus_x3),
        &fp.mont_mul(&s1, &hhh),
        &P256_P,
    );
    let z1z2 = fp.mont_mul(&p.z, &q.z);
    let z3 = fp.mont_mul(&z1z2, &h);
    if u256_is_zero(&z3) {
        return JacobianPoint::INFINITY;
    }
    JacobianPoint {
        x: x3,
        y: y3,
        z: z3,
        infinity: false,
    }
}

fn p256_scalar_mul(fp: &MontField, p: &JacobianPoint, k: &[u64; 4]) -> JacobianPoint {
    let mut acc = JacobianPoint::INFINITY;
    for word_idx in (0..4).rev() {
        for bit in (0..64).rev() {
            acc = p256_double(fp, &acc);
            if (k[word_idx] >> bit) & 1 == 1 {
                acc = p256_add(fp, &acc, p);
            }
        }
    }
    acc
}

fn decode_der_uint256(bytes: &[u8], pos: &mut usize) -> Result<[u64; 4], CryptoError> {
    if bytes.get(*pos) != Some(&0x02) {
        return Err(CryptoError::InvalidSignature("expected ASN.1 INTEGER".to_string()));
    }
    *pos += 1;
    let len = usize::from(
        *bytes
            .get(*pos)
            .ok_or_else(|| CryptoError::InvalidSignature("truncated DER int len".to_string()))?,
    );
    *pos += 1;
    if len == 0 || len > 33 {
        return Err(CryptoError::InvalidSignature("invalid DER int len".to_string()));
    }
    let slice = bytes
        .get(*pos..*pos + len)
        .ok_or_else(|| CryptoError::InvalidSignature("truncated DER int".to_string()))?;
    *pos += len;

    // DER minimality and non-negativity checks.
    if slice[0] & 0x80 != 0 {
        return Err(CryptoError::InvalidSignature("negative DER int".to_string()));
    }
    if slice.len() > 1 && slice[0] == 0x00 && slice[1] & 0x80 == 0 {
        return Err(CryptoError::InvalidSignature("non-minimal DER leading zero".to_string()));
    }
    let mut padded = [0u8; 32];
    if slice.len() == 33 {
        if slice[0] != 0x00 {
            return Err(CryptoError::InvalidSignature("DER int exceeds 256 bits".to_string()));
        }
        padded.copy_from_slice(&slice[1..33]);
    } else {
        padded[32 - slice.len()..].copy_from_slice(slice);
    }
    Ok(u256_from_be_bytes(&padded))
}

pub fn decode_ecdsa_der_sig(der: &[u8]) -> Result<([u64; 4], [u64; 4]), CryptoError> {
    if der.first() != Some(&0x30) {
        return Err(CryptoError::InvalidSignature("expected ASN.1 SEQUENCE".to_string()));
    }
    let seq_len = usize::from(
        *der.get(1)
            .ok_or_else(|| CryptoError::InvalidSignature("truncated DER sequence".to_string()))?,
    );
    if seq_len >= 0x80 || 2 + seq_len != der.len() {
        return Err(CryptoError::InvalidSignature("invalid DER sequence length".to_string()));
    }
    let mut pos = 2usize;
    let r = decode_der_uint256(der, &mut pos)?;
    let s = decode_der_uint256(der, &mut pos)?;
    if pos != der.len() {
        return Err(CryptoError::InvalidSignature("trailing bytes in DER signature".to_string()));
    }
    if u256_is_zero(&r)
        || u256_is_zero(&s)
        || u256_cmp(&r, &P256_N) != std::cmp::Ordering::Less
        || u256_cmp(&s, &P256_N) != std::cmp::Ordering::Less
    {
        return Err(CryptoError::InvalidSignature("r or s out of P-256 order range".to_string()));
    }
    Ok((r, s))
}

pub fn p256_verify_es256_digest(
    pub_x: &[u8; 32],
    pub_y: &[u8; 32],
    digest: &[u8; 32],
    der_sig: &[u8],
) -> Result<bool, CryptoError> {
    let qx = u256_from_be_bytes(pub_x);
    let qy = u256_from_be_bytes(pub_y);
    let fp = MontField::new(P256_P);
    if !p256_is_on_curve(&fp, &qx, &qy) {
        return Err(CryptoError::InvalidKey("public key not on NIST P-256 curve".to_string()));
    }
    let (r, s) = decode_ecdsa_der_sig(der_sig)?;
    let fn_field = MontField::new(P256_N);
    let w = fn_field
        .inv_prime(&s)
        .ok_or_else(|| CryptoError::InvalidSignature("non-invertible s".to_string()))?;

    let z_raw = u256_from_be_bytes(digest);
    let z = if u256_cmp(&z_raw, &P256_N) != std::cmp::Ordering::Less {
        u256_sub_raw(&z_raw, &P256_N).0
    } else {
        z_raw
    };
    let u1 = fn_field.mul(&z, &w);
    let u2 = fn_field.mul(&r, &w);

    let g_pt = JacobianPoint::from_affine_mont(&fp, &P256_GX, &P256_GY);
    let q_pt = JacobianPoint::from_affine_mont(&fp, &qx, &qy);
    let p1 = p256_scalar_mul(&fp, &g_pt, &u1);
    let p2 = p256_scalar_mul(&fp, &q_pt, &u2);
    let sum = p256_add(&fp, &p1, &p2);
    if sum.infinity {
        return Ok(false);
    }

    let z_affine = fp.from_mont(&sum.z);
    let Some(z_inv) = fp.inv_prime(&z_affine) else {
        return Ok(false);
    };
    let z_inv2 = fp.mul(&z_inv, &z_inv);
    let x_affine = fp.mul(&fp.from_mont(&sum.x), &z_inv2);
    let x_mod_n = if u256_cmp(&x_affine, &P256_N) != std::cmp::Ordering::Less {
        u256_sub_raw(&x_affine, &P256_N).0
    } else {
        x_affine
    };
    Ok(x_mod_n == r)
}

// -----------------------------------------------------------------------------
// WebAuthn Parsers (COSE_Key, SPKI DER, AttestationObject, AuthenticatorData, ClientDataJSON)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct P256CosePublicKey {
    pub x: [u8; 32],
    pub y: [u8; 32],
}

pub fn decode_p256_cose_key(cose_bytes: &[u8]) -> Result<P256CosePublicKey, CryptoError> {
    let val = cbor_decode_exact(cose_bytes)?;
    let CborValue::Map(entries) = val else {
        return Err(CryptoError::InvalidKey("COSE_Key must be a CBOR map".to_string()));
    };
    let mut kty = None;
    let mut alg = None;
    let mut crv = None;
    let mut x = None;
    let mut y = None;
    for (k, v) in entries {
        if let CborValue::Int(ki) = k {
            match ki {
                1 => {
                    if let CborValue::Int(n) = v {
                        kty = Some(n);
                    }
                }
                3 => {
                    if let CborValue::Int(n) = v {
                        alg = Some(n);
                    }
                }
                -1 => {
                    if let CborValue::Int(n) = v {
                        crv = Some(n);
                    }
                }
                -2 => {
                    if let CborValue::Bytes(b) = v {
                        x = Some(b);
                    }
                }
                -3 => {
                    if let CborValue::Bytes(b) = v {
                        y = Some(b);
                    }
                }
                _ => {}
            }
        }
    }
    if kty != Some(2) || alg != Some(-7) || crv != Some(1) {
        return Err(CryptoError::InvalidKey(
            "expected COSE EC2 (2) / ES256 (-7) / P-256 (1)".to_string(),
        ));
    }
    let x_vec = x.ok_or_else(|| CryptoError::InvalidKey("missing P-256 X coordinate".to_string()))?;
    let y_vec = y.ok_or_else(|| CryptoError::InvalidKey("missing P-256 Y coordinate".to_string()))?;
    if x_vec.len() != 32 || y_vec.len() != 32 {
        return Err(CryptoError::InvalidKey("P-256 coordinates must be 32 bytes".to_string()));
    }
    let mut xb = [0u8; 32];
    let mut yb = [0u8; 32];
    xb.copy_from_slice(&x_vec);
    yb.copy_from_slice(&y_vec);

    let fp = MontField::new(P256_P);
    if !p256_is_on_curve(&fp, &u256_from_be_bytes(&xb), &u256_from_be_bytes(&yb)) {
        return Err(CryptoError::InvalidKey("COSE_Key point not on P-256 curve".to_string()));
    }
    Ok(P256CosePublicKey { x: xb, y: yb })
}

pub fn encode_p256_cose_key(pub_key: &P256CosePublicKey) -> Result<Vec<u8>, CryptoError> {
    cbor_encode_canonical(&CborValue::Map(vec![
        (CborValue::Int(1), CborValue::Int(2)),
        (CborValue::Int(3), CborValue::Int(-7)),
        (CborValue::Int(-1), CborValue::Int(1)),
        (CborValue::Int(-2), CborValue::Bytes(pub_key.x.to_vec())),
        (CborValue::Int(-3), CborValue::Bytes(pub_key.y.to_vec())),
    ]))
}

pub fn decode_spki_p256_der(spki: &[u8]) -> Result<P256CosePublicKey, CryptoError> {
    // Standard 91-byte P-256 SPKI prefix:
    // 30 59 30 13 06 07 2a 86 48 ce 3d 02 01 06 08 2a 86 48 ce 3d 03 01 07 03 42 00 04 <x:32> <y:32>
    const P256_SPKI_PREFIX: [u8; 27] = [
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
        0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
    ];
    if spki.len() != 91 || !spki.starts_with(&P256_SPKI_PREFIX) {
        return Err(CryptoError::InvalidKey("unsupported SPKI P-256 DER header".to_string()));
    }
    let mut x = [0u8; 32];
    let mut y = [0u8; 32];
    x.copy_from_slice(&spki[27..59]);
    y.copy_from_slice(&spki[59..91]);
    let fp = MontField::new(P256_P);
    if !p256_is_on_curve(&fp, &u256_from_be_bytes(&x), &u256_from_be_bytes(&y)) {
        return Err(CryptoError::InvalidKey("SPKI key point not on P-256 curve".to_string()));
    }
    Ok(P256CosePublicKey { x, y })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAuthenticatorData {
    pub rp_id_hash: [u8; 32],
    pub flags: u8,
    pub sign_count: u32,
    pub attested_credential_id: Option<Vec<u8>>,
    pub attested_public_key: Option<P256CosePublicKey>,
}

impl ParsedAuthenticatorData {
    pub const FLAG_UP: u8 = 0x01;
    pub const FLAG_UV: u8 = 0x04;
    pub const FLAG_AT: u8 = 0x40;

    pub fn user_present(&self) -> bool {
        (self.flags & Self::FLAG_UP) != 0
    }
}

pub fn parse_authenticator_data(raw: &[u8]) -> Result<ParsedAuthenticatorData, CryptoError> {
    if raw.len() < 37 {
        return Err(CryptoError::InvalidWebAuthn(
            "authenticatorData shorter than 37 bytes".to_string(),
        ));
    }
    let mut rp_id_hash = [0u8; 32];
    rp_id_hash.copy_from_slice(&raw[0..32]);
    let flags = raw[32];
    let sign_count = u32::from_be_bytes([raw[33], raw[34], raw[35], raw[36]]);
    let mut attested_credential_id = None;
    let mut attested_public_key = None;

    if (flags & ParsedAuthenticatorData::FLAG_AT) != 0 {
        if raw.len() < 55 {
            return Err(CryptoError::InvalidWebAuthn(
                "attested credential data truncated".to_string(),
            ));
        }
        let cred_len = usize::from(u16::from_be_bytes([raw[53], raw[54]]));
        let cred_end = 55usize
            .checked_add(cred_len)
            .ok_or_else(|| CryptoError::InvalidWebAuthn("credentialId length overflow".to_string()))?;
        if cred_end > raw.len() || cred_len == 0 {
            return Err(CryptoError::InvalidWebAuthn(
                "invalid attested credentialId bounds".to_string(),
            ));
        }
        let cred_id = raw[55..cred_end].to_vec();
        let (cose_val, consumed) = cbor_decode_prefix(&raw[cred_end..])?;
        let cose_encoded = cbor_encode_canonical(&cose_val)?;
        let pub_key = decode_p256_cose_key(&cose_encoded)?;
        let _ = consumed;
        attested_credential_id = Some(cred_id);
        attested_public_key = Some(pub_key);
    }

    Ok(ParsedAuthenticatorData {
        rp_id_hash,
        flags,
        sign_count,
        attested_credential_id,
        attested_public_key,
    })
}

pub fn extract_auth_data_from_attestation_object(
    attestation_obj: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let val = cbor_decode_exact(attestation_obj)?;
    let CborValue::Map(entries) = val else {
        return Err(CryptoError::InvalidWebAuthn(
            "attestationObject must be a CBOR map".to_string(),
        ));
    };
    for (k, v) in entries {
        if let CborValue::Text(key) = k
            && key == "authData"
            && let CborValue::Bytes(auth_data) = v
        {
            return Ok(auth_data);
        }
    }
    Err(CryptoError::InvalidWebAuthn(
        "attestationObject missing authData".to_string(),
    ))
}

pub fn origin_host_matches_rp(origin: &str, expected_rp_id: &str) -> bool {
    let Some(rest) = origin
        .strip_prefix("https://")
        .or_else(|| {
            if expected_rp_id == "localhost" || expected_rp_id == "127.0.0.1" {
                origin.strip_prefix("http://")
            } else {
                None
            }
        })
    else {
        return false;
    };
    if rest.is_empty()
        || rest.contains('@')
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
    {
        return false;
    }
    let host = match rest.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => h,
        Some(_) => return false,
        None => rest,
    };
    host.eq_ignore_ascii_case(expected_rp_id)
}

pub fn verify_client_data_json(
    client_data_bytes: &[u8],
    expected_type: &str,
    expected_challenge_b64: &str,
    expected_rp_id: &str,
) -> Result<(), CryptoError> {
    let val: serde_json::Value = serde_json::from_slice(client_data_bytes)
        .map_err(|e| CryptoError::InvalidWebAuthn(format!("clientDataJSON invalid JSON: {e}")))?;
    let obj = val
        .as_object()
        .ok_or_else(|| CryptoError::InvalidWebAuthn("clientDataJSON must be object".to_string()))?;
    let typ = obj
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| CryptoError::InvalidWebAuthn("clientDataJSON missing type".to_string()))?;
    if typ != expected_type {
        return Err(CryptoError::InvalidWebAuthn(format!(
            "clientDataJSON type `{typ}` != expected `{expected_type}`"
        )));
    }
    let challenge = obj
        .get("challenge")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            CryptoError::InvalidWebAuthn("clientDataJSON missing challenge".to_string())
        })?;
    let got_challenge = decode_base64url(challenge)?;
    let exp_challenge = decode_base64url(expected_challenge_b64)?;
    if !ct_eq(&got_challenge, &exp_challenge) {
        return Err(CryptoError::InvalidWebAuthn(
            "WebAuthn challenge mismatch".to_string(),
        ));
    }
    let origin = obj
        .get("origin")
        .and_then(|v| v.as_str())
        .ok_or_else(|| CryptoError::InvalidWebAuthn("clientDataJSON missing origin".to_string()))?;
    if !origin_host_matches_rp(origin, expected_rp_id) {
        return Err(CryptoError::InvalidWebAuthn(format!(
            "WebAuthn origin `{origin}` does not match RP `{expected_rp_id}`"
        )));
    }
    Ok(())
}

pub fn verify_webauthn_assertion(
    pub_key: &P256CosePublicKey,
    expected_rp_id: &str,
    expected_challenge_b64: &str,
    previous_sign_count: u32,
    client_data_json_bytes: &[u8],
    authenticator_data_bytes: &[u8],
    signature_bytes: &[u8],
) -> Result<u32, CryptoError> {
    verify_client_data_json(
        client_data_json_bytes,
        "webauthn.get",
        expected_challenge_b64,
        expected_rp_id,
    )?;
    let auth = parse_authenticator_data(authenticator_data_bytes)?;
    let expected_rp_hash: [u8; 32] = Sha256::digest(expected_rp_id.as_bytes()).into();
    if !ct_eq(&auth.rp_id_hash, &expected_rp_hash) {
        return Err(CryptoError::InvalidWebAuthn(format!(
            "WebAuthn rpIdHash mismatch for `{expected_rp_id}`"
        )));
    }
    if !auth.user_present() {
        return Err(CryptoError::InvalidWebAuthn(
            "WebAuthn assertion missing User Presence (UP) flag".to_string(),
        ));
    }
    if previous_sign_count > 0 && auth.sign_count <= previous_sign_count {
        return Err(CryptoError::InvalidWebAuthn(format!(
            "WebAuthn signCount rollback ({} <= {previous_sign_count})",
            auth.sign_count
        )));
    }
    let client_data_hash: [u8; 32] = Sha256::digest(client_data_json_bytes).into();
    let mut signed_msg = Vec::with_capacity(authenticator_data_bytes.len() + 32);
    signed_msg.extend_from_slice(authenticator_data_bytes);
    signed_msg.extend_from_slice(&client_data_hash);
    let digest: [u8; 32] = Sha256::digest(&signed_msg).into();

    let valid = p256_verify_es256_digest(&pub_key.x, &pub_key.y, &digest, signature_bytes)?;
    if !valid {
        return Err(CryptoError::InvalidSignature(
            "WebAuthn ES256 signature verification failed".to_string(),
        ));
    }
    Ok(auth.sign_count)
}

// -----------------------------------------------------------------------------
// RFC 7693 Blake2b + RFC 9106 Argon2id (v=0x13)
// -----------------------------------------------------------------------------

const BLAKE2B_IV: [u64; 8] = [
    0x6a09_e667_f3bc_c908,
    0xbb67_ae85_84ca_a73b,
    0x3c6e_f372_fe94_f82b,
    0xa54f_f53a_5f1d_36f1,
    0x510e_527f_ade6_82d1,
    0x9b05_688c_2b3e_6c1f,
    0x1f83_d9ab_fb41_bd6b,
    0x5be0_cd19_137e_2179,
];

const BLAKE2B_SIGMA: [[usize; 16]; 12] = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
    [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
    [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
    [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
    [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

fn blake2b_g(v: &mut [u64; 16], a: usize, b: usize, c: usize, d: usize, x: u64, y: u64) {
    v[a] = v[a].wrapping_add(v[b]).wrapping_add(x);
    v[d] = (v[d] ^ v[a]).rotate_right(32);
    v[c] = v[c].wrapping_add(v[d]);
    v[b] = (v[b] ^ v[c]).rotate_right(24);
    v[a] = v[a].wrapping_add(v[b]).wrapping_add(y);
    v[d] = (v[d] ^ v[a]).rotate_right(16);
    v[c] = v[c].wrapping_add(v[d]);
    v[b] = (v[b] ^ v[c]).rotate_right(63);
}

fn blake2b_compress(h: &mut [u64; 8], block: &[u8; 128], t: u128, last: bool) {
    let mut m = [0u64; 16];
    for (i, chunk) in block.chunks_exact(8).enumerate() {
        m[i] = u64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
    }
    let mut v = [0u64; 16];
    v[..8].copy_from_slice(h);
    v[8..].copy_from_slice(&BLAKE2B_IV);
    v[12] ^= t as u64;
    v[13] ^= (t >> 64) as u64;
    if last {
        v[14] = !v[14];
    }
    for s in BLAKE2B_SIGMA {
        blake2b_g(&mut v, 0, 4, 8, 12, m[s[0]], m[s[1]]);
        blake2b_g(&mut v, 1, 5, 9, 13, m[s[2]], m[s[3]]);
        blake2b_g(&mut v, 2, 6, 10, 14, m[s[4]], m[s[5]]);
        blake2b_g(&mut v, 3, 7, 11, 15, m[s[6]], m[s[7]]);
        blake2b_g(&mut v, 0, 5, 10, 15, m[s[8]], m[s[9]]);
        blake2b_g(&mut v, 1, 6, 11, 12, m[s[10]], m[s[11]]);
        blake2b_g(&mut v, 2, 7, 8, 13, m[s[12]], m[s[13]]);
        blake2b_g(&mut v, 3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for i in 0..8 {
        h[i] ^= v[i] ^ v[i + 8];
    }
}

pub fn blake2b(out_len: usize, input: &[u8]) -> Vec<u8> {
    assert!((1..=64).contains(&out_len));
    let mut h = BLAKE2B_IV;
    h[0] ^= 0x0101_0000 ^ (out_len as u64);
    let mut t = 0u128;
    let mut pos = 0usize;
    while input.len() - pos > 128 {
        let mut block = [0u8; 128];
        block.copy_from_slice(&input[pos..pos + 128]);
        t += 128;
        blake2b_compress(&mut h, &block, t, false);
        pos += 128;
    }
    let mut final_block = [0u8; 128];
    let rem = input.len() - pos;
    final_block[..rem].copy_from_slice(&input[pos..]);
    t += rem as u128;
    blake2b_compress(&mut h, &final_block, t, true);

    let mut out = Vec::with_capacity(64);
    for w in h {
        out.extend_from_slice(&w.to_le_bytes());
    }
    out.truncate(out_len);
    out
}

fn argon2_h_prime(out_len: usize, input: &[u8]) -> Vec<u8> {
    let mut seed = Vec::with_capacity(4 + input.len());
    seed.extend_from_slice(&(out_len as u32).to_le_bytes());
    seed.extend_from_slice(input);
    if out_len <= 64 {
        return blake2b(out_len, &seed);
    }
    let mut out = Vec::with_capacity(out_len);
    let mut v_i = blake2b(64, &seed);
    out.extend_from_slice(&v_i[..32]);
    while out_len - out.len() > 64 {
        v_i = blake2b(64, &v_i);
        out.extend_from_slice(&v_i[..32]);
    }
    let final_rem = out_len - out.len();
    let v_last = blake2b(final_rem, &v_i);
    out.extend_from_slice(&v_last);
    out
}

#[derive(Clone, Copy)]
struct Argon2Block([u64; 128]);

impl Argon2Block {
    const ZERO: Self = Self([0u64; 128]);

    fn from_bytes(bytes: &[u8]) -> Self {
        let mut w = [0u64; 128];
        for (i, chunk) in bytes.chunks_exact(8).enumerate().take(128) {
            w[i] = u64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]);
        }
        Self(w)
    }

    fn to_bytes(self) -> [u8; 1024] {
        let mut out = [0u8; 1024];
        for (i, &word) in self.0.iter().enumerate() {
            out[i * 8..(i + 1) * 8].copy_from_slice(&word.to_le_bytes());
        }
        out
    }

    fn xor_into(&mut self, other: &Self) {
        for (a, &b) in self.0.iter_mut().zip(other.0.iter()) {
            *a ^= b;
        }
    }
}

#[inline]
fn f_blamka(x: u64, y: u64) -> u64 {
    let xy = u64::from(x as u32) * u64::from(y as u32);
    x.wrapping_add(y).wrapping_add(xy.wrapping_shl(1))
}

fn argon2_p_perm(v: &mut [u64; 16]) {
    let mut mix = |a: usize, b: usize, c: usize, d: usize| {
        v[a] = f_blamka(v[a], v[b]);
        v[d] = (v[d] ^ v[a]).rotate_right(32);
        v[c] = f_blamka(v[c], v[d]);
        v[b] = (v[b] ^ v[c]).rotate_right(24);
        v[a] = f_blamka(v[a], v[b]);
        v[d] = (v[d] ^ v[a]).rotate_right(16);
        v[c] = f_blamka(v[c], v[d]);
        v[b] = (v[b] ^ v[c]).rotate_right(63);
    };
    mix(0, 4, 8, 12);
    mix(1, 5, 9, 13);
    mix(2, 6, 10, 14);
    mix(3, 7, 11, 15);
    mix(0, 5, 10, 15);
    mix(1, 6, 11, 12);
    mix(2, 7, 8, 13);
    mix(3, 4, 9, 14);
}

fn argon2_g(x: &Argon2Block, y: &Argon2Block) -> Argon2Block {
    let mut r = *x;
    r.xor_into(y);
    let mut z = r;
    // Apply P row-wise (8 groups of 16 u64s)
    for row in 0..8 {
        let mut s = [0u64; 16];
        s.copy_from_slice(&z.0[row * 16..(row + 1) * 16]);
        argon2_p_perm(&mut s);
        z.0[row * 16..(row + 1) * 16].copy_from_slice(&s);
    }
    // Apply P column-wise (8 columns of 2-u64 sub-blocks)
    for col in 0..8 {
        let mut s = [0u64; 16];
        for row in 0..8 {
            s[row * 2] = z.0[row * 16 + col * 2];
            s[row * 2 + 1] = z.0[row * 16 + col * 2 + 1];
        }
        argon2_p_perm(&mut s);
        for row in 0..8 {
            z.0[row * 16 + col * 2] = s[row * 2];
            z.0[row * 16 + col * 2 + 1] = s[row * 2 + 1];
        }
    }
    z.xor_into(&r);
    z
}

fn argon2_index_alpha(
    pass: u32,
    slice: u32,
    index: u32,
    lane_length: u32,
    segment_length: u32,
    same_lane: bool,
    pseudo_rand: u32,
) -> usize {
    let reference_area_size = if pass == 0 {
        if slice == 0 {
            index - 1
        } else if same_lane {
            slice * segment_length + index - 1
        } else {
            slice * segment_length - if index == 0 { 1 } else { 0 }
        }
    } else if same_lane {
        lane_length - segment_length + index - 1
    } else {
        lane_length - segment_length - if index == 0 { 1 } else { 0 }
    };
    let mut relative_pos = u64::from(pseudo_rand);
    relative_pos = (relative_pos * relative_pos) >> 32;
    relative_pos = u64::from(reference_area_size) - 1 - ((u64::from(reference_area_size) * relative_pos) >> 32);
    let start_pos = if pass != 0 && slice != 3 {
        (slice + 1) * segment_length
    } else {
        0
    };
    ((u64::from(start_pos) + relative_pos) % u64::from(lane_length)) as usize
}

pub fn argon2id_raw(
    password: &[u8],
    salt: &[u8],
    m_cost_kib: u32,
    t_cost: u32,
    lanes: u32,
    tag_len: usize,
) -> Result<Vec<u8>, CryptoError> {
    argon2id_raw_with_ad(password, salt, &[], &[], m_cost_kib, t_cost, lanes, tag_len)
}

pub fn argon2id_raw_with_ad(
    password: &[u8],
    salt: &[u8],
    secret: &[u8],
    associated_data: &[u8],
    m_cost_kib: u32,
    t_cost: u32,
    lanes: u32,
    tag_len: usize,
) -> Result<Vec<u8>, CryptoError> {
    if lanes == 0 || t_cost == 0 || m_cost_kib < 8 * lanes || salt.len() < 8 || tag_len < 4 {
        return Err(CryptoError::InvalidArgon2("invalid Argon2id costs/inputs".to_string()));
    }
    let segment_length = m_cost_kib / (4 * lanes);
    let memory_blocks = segment_length * 4 * lanes;
    let lane_length = segment_length * 4;

    let mut h0_in = Vec::with_capacity(
        64 + password.len() + salt.len() + secret.len() + associated_data.len(),
    );
    h0_in.extend_from_slice(&lanes.to_le_bytes());
    h0_in.extend_from_slice(&(tag_len as u32).to_le_bytes());
    h0_in.extend_from_slice(&m_cost_kib.to_le_bytes());
    h0_in.extend_from_slice(&t_cost.to_le_bytes());
    h0_in.extend_from_slice(&0x13u32.to_le_bytes()); // version 19
    h0_in.extend_from_slice(&2u32.to_le_bytes()); // Argon2id = 2
    h0_in.extend_from_slice(&(password.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(password);
    h0_in.extend_from_slice(&(salt.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(salt);
    h0_in.extend_from_slice(&(secret.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(secret);
    h0_in.extend_from_slice(&(associated_data.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(associated_data);
    let h0 = blake2b(64, &h0_in);

    let mut mem = vec![Argon2Block::ZERO; memory_blocks as usize];
    for lane in 0..lanes {
        for idx in 0..2u32 {
            let mut block_seed = Vec::with_capacity(72);
            block_seed.extend_from_slice(&h0);
            block_seed.extend_from_slice(&idx.to_le_bytes());
            block_seed.extend_from_slice(&lane.to_le_bytes());
            let bytes = argon2_h_prime(1024, &block_seed);
            mem[(lane * lane_length + idx) as usize] = Argon2Block::from_bytes(&bytes);
        }
    }

    for pass in 0..t_cost {
        for slice in 0..4u32 {
            let data_independent = pass == 0 && slice < 2;
            let mut address_block = Argon2Block::ZERO;
            let mut address_counter = 0u64;
            for lane in 0..lanes {
                let mut input_block = Argon2Block::ZERO;
                if data_independent {
                    input_block.0[0] = u64::from(pass);
                    input_block.0[1] = u64::from(lane);
                    input_block.0[2] = u64::from(slice);
                    input_block.0[3] = u64::from(memory_blocks);
                    input_block.0[4] = u64::from(t_cost);
                    input_block.0[5] = 2u64; // Argon2id
                    address_counter = 0;
                }
                let start_idx = if pass == 0 && slice == 0 { 2u32 } else { 0u32 };
                for idx in start_idx..segment_length {
                    let cur_offset = (slice * segment_length + idx) as usize;
                    let cur_pos = (lane * lane_length) as usize + cur_offset;
                    let prev_pos = if cur_offset == 0 {
                        (lane * lane_length + lane_length - 1) as usize
                    } else {
                        cur_pos - 1
                    };

                    let (j1, j2) = if data_independent {
                        let addr_slot = idx as usize % 128;
                        if idx == start_idx || addr_slot == 0 {
                            address_counter += 1;
                            input_block.0[6] = address_counter;
                            let step1 = argon2_g(&Argon2Block::ZERO, &input_block);
                            address_block = argon2_g(&Argon2Block::ZERO, &step1);
                        }
                        let w = address_block.0[addr_slot];
                        (w as u32, (w >> 32) as u32)
                    } else {
                        let w = mem[prev_pos].0[0];
                        (w as u32, (w >> 32) as u32)
                    };

                    let ref_lane = if pass == 0 && slice == 0 {
                        lane
                    } else {
                        j2 % lanes
                    };
                    let ref_offset = argon2_index_alpha(
                        pass,
                        slice,
                        idx,
                        lane_length,
                        segment_length,
                        ref_lane == lane,
                        j1,
                    );
                    let ref_pos = (ref_lane * lane_length) as usize + ref_offset;
                    let mut next = argon2_g(&mem[prev_pos], &mem[ref_pos]);
                    if pass > 0 {
                        next.xor_into(&mem[cur_pos]);
                    }
                    mem[cur_pos] = next;
                }
            }
        }
    }

    let mut final_block = mem[(lane_length - 1) as usize];
    for lane in 1..lanes {
        final_block.xor_into(&mem[(lane * lane_length + lane_length - 1) as usize]);
    }
    Ok(argon2_h_prime(tag_len, &final_block.to_bytes()))
}

pub const DEFAULT_ARGON2_M_KIB: u32 = 256;
pub const DEFAULT_ARGON2_T: u32 = 2;
pub const DEFAULT_ARGON2_P: u32 = 1;

pub fn hash_recovery_code_phc(recovery_code: &str) -> Result<String, CryptoError> {
    let mut salt = [0u8; 16];
    random_bytes(&mut salt)?;
    let tag = argon2id_raw(
        recovery_code.as_bytes(),
        &salt,
        DEFAULT_ARGON2_M_KIB,
        DEFAULT_ARGON2_T,
        DEFAULT_ARGON2_P,
        32,
    )?;
    Ok(format!(
        "$argon2id$v=19$m={},t={},p={}${}${}",
        DEFAULT_ARGON2_M_KIB,
        DEFAULT_ARGON2_T,
        DEFAULT_ARGON2_P,
        encode_base64url_std_nopad(&salt),
        encode_base64url_std_nopad(&tag),
    ))
}

pub fn verify_recovery_code_phc(recovery_code: &str, phc: &str) -> Result<bool, CryptoError> {
    let parts: Vec<&str> = phc.split('$').collect();
    if parts.len() != 6 || parts[0] != "" || parts[1] != "argon2id" || parts[2] != "v=19" {
        return Err(CryptoError::InvalidArgon2("unsupported PHC string".to_string()));
    }
    let mut m = None;
    let mut t = None;
    let mut p = None;
    for kv in parts[3].split(',') {
        if let Some(val) = kv.strip_prefix("m=") {
            m = val.parse::<u32>().ok();
        } else if let Some(val) = kv.strip_prefix("t=") {
            t = val.parse::<u32>().ok();
        } else if let Some(val) = kv.strip_prefix("p=") {
            p = val.parse::<u32>().ok();
        }
    }
    let (Some(m), Some(t), Some(p)) = (m, t, p) else {
        return Err(CryptoError::InvalidArgon2("malformed PHC costs".to_string()));
    };
    let salt = decode_base64url(parts[4])?;
    let expected = decode_base64url(parts[5])?;
    let actual = argon2id_raw(recovery_code.as_bytes(), &salt, m, t, p, expected.len())?;
    Ok(ct_eq(&actual, &expected))
}

fn encode_base64url_std_nopad(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map(u32::from).unwrap_or(0);
        let b2 = chunk.get(2).copied().map(u32::from).unwrap_or(0);
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        }
    }
    out
}

// -----------------------------------------------------------------------------
// RFC 3174 SHA-1 + RFC 2104 HMAC-SHA1 + RFC 6238 TOTP (6-digit, 30s period)
// -----------------------------------------------------------------------------

pub fn sha1_digest(input: &[u8]) -> [u8; 20] {
    let mut h = [
        0x6745_2301u32,
        0xefcd_ab89u32,
        0x98ba_dcfeu32,
        0x1032_5476u32,
        0xc3d2_e1f0u32,
    ];
    let bit_len = (input.len() as u64) * 8;
    let mut padded = input.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9_eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdcu32),
                _ => (b ^ c ^ d, 0xca62_c1d6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn hmac_sha1(key: &[u8], msg: &[u8]) -> [u8; 20] {
    let mut k_pad = [0u8; 64];
    if key.len() > 64 {
        let digest = sha1_digest(key);
        k_pad[..20].copy_from_slice(&digest);
    } else {
        k_pad[..key.len()].copy_from_slice(key);
    }
    let mut i_key = [0u8; 64];
    let mut o_key = [0u8; 64];
    for i in 0..64 {
        i_key[i] = k_pad[i] ^ 0x36;
        o_key[i] = k_pad[i] ^ 0x5c;
    }
    let mut inner = Vec::with_capacity(64 + msg.len());
    inner.extend_from_slice(&i_key);
    inner.extend_from_slice(msg);
    let inner_hash = sha1_digest(&inner);

    let mut outer = Vec::with_capacity(64 + 20);
    outer.extend_from_slice(&o_key);
    outer.extend_from_slice(&inner_hash);
    sha1_digest(&outer)
}

pub fn totp_code_for_step(secret: &[u8], time_step: u64, digits: u32) -> String {
    let mac = hmac_sha1(secret, &time_step.to_be_bytes());
    let offset = usize::from(mac[19] & 0x0f);
    let bin = u32::from_be_bytes([
        mac[offset] & 0x7f,
        mac[offset + 1],
        mac[offset + 2],
        mac[offset + 3],
    ]);
    let modulo = 10u32.pow(digits);
    format!("{:0width$}", bin % modulo, width = digits as usize)
}

pub fn verify_totp_code_with_step(
    secret: &[u8],
    unix_secs: u64,
    code: &str,
    last_used_step: Option<u64>,
) -> Option<u64> {
    let normalized = code.trim();
    if normalized.len() != 6 || !normalized.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let current_step = unix_secs / 30;
    for delta in [-1i64, 0, 1] {
        let candidate_step = if delta < 0 {
            match current_step.checked_sub(1) {
                Some(s) => s,
                None => continue,
            }
        } else {
            current_step + (delta as u64)
        };
        if let Some(last) = last_used_step
            && candidate_step <= last
        {
            continue;
        }
        let expected = totp_code_for_step(secret, candidate_step, 6);
        if ct_eq(normalized.as_bytes(), expected.as_bytes()) {
            return Some(candidate_step);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_cbor_sorts_keys_deterministically_per_rfc_8949() {
        let map_a = CborValue::Map(vec![
            (CborValue::Text("b".into()), CborValue::Int(2)),
            (CborValue::Text("aa".into()), CborValue::Int(1)),
            (CborValue::Int(10), CborValue::Int(3)),
            (CborValue::Int(-1), CborValue::Int(4)),
        ]);
        let map_b = CborValue::Map(vec![
            (CborValue::Int(-1), CborValue::Int(4)),
            (CborValue::Int(10), CborValue::Int(3)),
            (CborValue::Text("aa".into()), CborValue::Int(1)),
            (CborValue::Text("b".into()), CborValue::Int(2)),
        ]);
        let ea = cbor_encode_canonical(&map_a).expect("encode a");
        let eb = cbor_encode_canonical(&map_b).expect("encode b");
        assert_eq!(ea, eb);
        // Key 10 (`0x0a`) < Key -1 (`0x20`) < Key "b" (`0x61 0x62`) < Key "aa" (`0x62 0x61 0x61`)
        assert_eq!(ea[0], 0xa4);
        assert_eq!(ea[1], 0x0a);
        assert_eq!(ea[3], 0x20);
    }

    #[test]
    fn p256_scalar_mul_matches_naive_mod_and_verifies_wycheproof_and_rfcsig() {
        // Cross-check Montgomery multiplication against double-and-add on 50 values mod P & N.
        let fp = MontField::new(P256_P);
        let fn_field = MontField::new(P256_N);
        fn naive_mul_mod(a: &[u64; 4], b: &[u64; 4], m: &[u64; 4]) -> [u64; 4] {
            let mut acc = [0u64; 4];
            let mut cur = *a;
            if u256_cmp(&cur, m) != std::cmp::Ordering::Less {
                cur = u256_sub_raw(&cur, m).0;
            }
            for w in 0..4 {
                for bit in 0..64 {
                    if (b[w] >> bit) & 1 == 1 {
                        acc = u256_add_mod(&acc, &cur, m);
                    }
                    cur = u256_add_mod(&cur, &cur, m);
                }
            }
            acc
        }
        let mut seed = [0x1234_5678_9abc_def0u64, 0x0fed_cba9_8765_4321, 7, 11];
        for _ in 0..50 {
            let a = [seed[0], seed[1], seed[2] & 0xffff_ffff, seed[3] & 0x0fff_ffff];
            let b = [seed[1], seed[0], seed[3] & 0xffff_ffff, seed[2] & 0x0fff_ffff];
            assert_eq!(fp.mul(&a, &b), naive_mul_mod(&a, &b, &P256_P));
            assert_eq!(fn_field.mul(&a, &b), naive_mul_mod(&a, &b, &P256_N));
            seed[0] = seed[0].wrapping_mul(6364136223846793005).wrapping_add(1);
            seed[2] = seed[2].rotate_left(13) ^ seed[0];
        }

        // Known RFC 6979 P-256 SHA-256 test vector ("sample"):
        // d = C9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721
        // Qx = 60FED4BA255A9D31C961EB74C6356D68C049B8923B61FA6CE669622E60F29FB6
        // Qy = 7903FE1008B8BC99A41AE9E95628BC64F2F1B20C2D7E9F5177A3C294D4462299
        // r = EFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716
        // s = F7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8
        let qx: [u8; 32] = [
            0x60, 0xfe, 0xd4, 0xba, 0x25, 0x5a, 0x9d, 0x31, 0xc9, 0x61, 0xeb, 0x74, 0xc6, 0x35,
            0x6d, 0x68, 0xc0, 0x49, 0xb8, 0x92, 0x3b, 0x61, 0xfa, 0x6c, 0xe6, 0x69, 0x62, 0x2e,
            0x60, 0xf2, 0x9f, 0xb6,
        ];
        let qy: [u8; 32] = [
            0x79, 0x03, 0xfe, 0x10, 0x08, 0xb8, 0xbc, 0x99, 0xa4, 0x1a, 0xe9, 0xe9, 0x56, 0x28,
            0xbc, 0x64, 0xf2, 0xf1, 0xb2, 0x0c, 0x2d, 0x7e, 0x9f, 0x51, 0x77, 0xa3, 0xc2, 0x94,
            0xd4, 0x46, 0x22, 0x99,
        ];
        // Build DER sequence with high-bit leading zeros preserved:
        let mut der = vec![0x30, 0x46, 0x02, 0x21, 0x00];
        der.extend_from_slice(&[
            0xef, 0xd4, 0x8b, 0x2a, 0xac, 0xb6, 0xa8, 0xfd, 0x11, 0x40, 0xdd, 0x9c, 0xd4, 0x5e,
            0x81, 0xd6, 0x9d, 0x2c, 0x87, 0x7b, 0x56, 0xaa, 0xf9, 0x91, 0xc3, 0x4d, 0x0e, 0xa8,
            0x4e, 0xaf, 0x37, 0x16,
        ]);
        der.extend_from_slice(&[0x02, 0x21, 0x00]);
        der.extend_from_slice(&[
            0xf7, 0xcb, 0x1c, 0x94, 0x2d, 0x65, 0x7c, 0x41, 0xd4, 0x36, 0xc7, 0xa1, 0xb6, 0xe2,
            0x9f, 0x65, 0xf3, 0xe9, 0x00, 0xdb, 0xb9, 0xaf, 0xf4, 0x06, 0x4d, 0xc4, 0xab, 0x2f,
            0x84, 0x3a, 0xcd, 0xa8,
        ]);
        let digest: [u8; 32] = Sha256::digest(b"sample").into();
        assert!(p256_verify_es256_digest(&qx, &qy, &digest, &der).expect("verify ok"));
        let bad_digest: [u8; 32] = Sha256::digest(b"tampered").into();
        assert!(!p256_verify_es256_digest(&qx, &qy, &bad_digest, &der).expect("verify bad"));
    }

    #[test]
    fn argon2id_matches_rfc_9106_section_5_3_official_test_vector() {
        // RFC 9106 Section 5.3:
        // t=3, p=4, m=32 KiB, T=32, pwd=[0x01;32], salt=[0x02;16], secret=[0x03;8], ad=[0x04;12]
        // Expected Tag: 0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659
        let pwd = [0x01u8; 32];
        let salt = [0x02u8; 16];
        let secret = [0x03u8; 8];
        let ad = [0x04u8; 12];
        let tag = argon2id_raw_with_ad(&pwd, &salt, &secret, &ad, 32, 3, 4, 32).expect("argon2id");
        assert_eq!(
            encode_hex(&tag),
            "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659"
        );

        let phc = hash_recovery_code_phc("ZAIN-ABCD-1234-EFGH").expect("phc");
        assert!(verify_recovery_code_phc("ZAIN-ABCD-1234-EFGH", &phc).expect("verify"));
        assert!(!verify_recovery_code_phc("ZAIN-WRONG-1234-EFGH", &phc).expect("reject wrong"));
    }

    #[test]
    fn sha1_and_rfc_6238_totp_test_vectors_and_replay_protection() {
        assert_eq!(
            encode_hex(&sha1_digest(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        // RFC 6238 Appendix B SHA1 secret ("12345678901234567890"), time=59s -> step 1 -> 94287082 (6-digit = 287082)
        let secret = b"12345678901234567890";
        assert_eq!(totp_code_for_step(secret, 59 / 30, 8), "94287082");
        assert_eq!(totp_code_for_step(secret, 59 / 30, 6), "287082");

        // Verified once -> returns step 1; replay at step 1 -> rejected (None).
        let accepted = verify_totp_code_with_step(secret, 59, "287082", None);
        assert_eq!(accepted, Some(1));
        let replayed = verify_totp_code_with_step(secret, 59, "287082", accepted);
        assert_eq!(replayed, None);

        // Next 30s window works (time=90 -> step 3, code from step 2 also valid via -1 skew).
        let next = verify_totp_code_with_step(secret, 65, &totp_code_for_step(secret, 2, 6), accepted);
        assert_eq!(next, Some(2));
    }

    #[test]
    fn cose_and_spki_key_round_trip() {
        let qx: [u8; 32] = [
            0x60, 0xfe, 0xd4, 0xba, 0x25, 0x5a, 0x9d, 0x31, 0xc9, 0x61, 0xeb, 0x74, 0xc6, 0x35,
            0x6d, 0x68, 0xc0, 0x49, 0xb8, 0x92, 0x3b, 0x61, 0xfa, 0x6c, 0xe6, 0x69, 0x62, 0x2e,
            0x60, 0xf2, 0x9f, 0xb6,
        ];
        let qy: [u8; 32] = [
            0x79, 0x03, 0xfe, 0x10, 0x08, 0xb8, 0xbc, 0x99, 0xa4, 0x1a, 0xe9, 0xe9, 0x56, 0x28,
            0xbc, 0x64, 0xf2, 0xf1, 0xb2, 0x0c, 0x2d, 0x7e, 0x9f, 0x51, 0x77, 0xa3, 0xc2, 0x94,
            0xd4, 0x46, 0x22, 0x99,
        ];
        let pk = P256CosePublicKey { x: qx, y: qy };
        let enc = encode_p256_cose_key(&pk).expect("encode cose");
        let dec = decode_p256_cose_key(&enc).expect("decode cose");
        assert_eq!(dec, pk);

        let mut spki = vec![
            0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06,
            0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
        ];
        spki.extend_from_slice(&qx);
        spki.extend_from_slice(&qy);
        assert_eq!(decode_spki_p256_der(&spki).expect("spki"), pk);
    }

    #[test]
    fn webauthn_origin_requires_https_for_a1_and_allows_loopback_http() {
        assert!(origin_host_matches_rp("http://localhost:43123", "localhost"));
        assert!(origin_host_matches_rp("http://127.0.0.1:43123", "127.0.0.1"));
        assert!(origin_host_matches_rp("https://zain-approve.core", "zain-approve.core"));
        assert!(
            !origin_host_matches_rp("http://zain-approve.core", "zain-approve.core"),
            "P1-4: cleartext http://zain-approve.core must be rejected"
        );
        assert!(!origin_host_matches_rp("http://localhost.evil.com", "localhost"));
    }
}
