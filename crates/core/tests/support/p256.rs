#![forbid(unsafe_code)]
#![allow(dead_code)]

//! Pure-Rust NIST P-256 `ES256` WebAuthn test authenticator helper.
//! Used strictly inside `c13_webauthn_approvals` and `c18_core_mode_t15` integration tests.

use sha2::{Digest, Sha256};
use zain_contracts::WebAuthnAssertionWire;
use zain_core::approval_crypto::{
    CborValue, P256CosePublicKey, cbor_encode_canonical, encode_base64url, encode_p256_cose_key,
    p256_verify_es256_digest,
};

const P256_P: [u64; 4] = [
    0xffff_ffff_ffff_ffff,
    0x0000_0000_ffff_ffff,
    0x0000_0000_0000_0000,
    0xffff_ffff_0000_0001,
];

const P256_P_MINUS_2: [u64; 4] = [
    0xffff_ffff_ffff_fffd,
    0x0000_0000_ffff_ffff,
    0x0000_0000_0000_0000,
    0xffff_ffff_0000_0001,
];

const P256_N: [u64; 4] = [
    0xf3b9_cac2_fc63_2551,
    0xbce6_faad_a717_9e84,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_0000_0000,
];

const P256_N_MINUS_2: [u64; 4] = [
    0xf3b9_cac2_fc63_254f,
    0xbce6_faad_a717_9e84,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_0000_0000,
];

const P256_GX: [u64; 4] = [
    0xf4a1_3945_d898_c296,
    0x7703_7d81_2deb_33a0,
    0xf8bc_e6e5_63a4_40f2,
    0x6b17_d1f2_e12c_4247,
];

const P256_GY: [u64; 4] = [
    0xcbb6_4068_37bf_51f5,
    0x2bce_3357_6b31_5ece,
    0x8ee7_eb4a_7c0f_9e16,
    0x4fe3_42e2_fe1a_7f9b,
];

fn u256_is_zero(a: &[u64; 4]) -> bool {
    (a[0] | a[1] | a[2] | a[3]) == 0
}

fn u256_cmp(a: &[u64; 4], b: &[u64; 4]) -> std::cmp::Ordering {
    for i in (0..4).rev() {
        if a[i] != b[i] {
            return a[i].cmp(&b[i]);
        }
    }
    std::cmp::Ordering::Equal
}

fn u256_add_raw(a: &[u64; 4], b: &[u64; 4]) -> ([u64; 4], bool) {
    let mut out = [0u64; 4];
    let mut carry = 0u128;
    for i in 0..4 {
        let sum = u128::from(a[i]) + u128::from(b[i]) + carry;
        out[i] = sum as u64;
        carry = sum >> 64;
    }
    (out, carry != 0)
}

fn u256_sub_raw(a: &[u64; 4], b: &[u64; 4]) -> ([u64; 4], bool) {
    let mut out = [0u64; 4];
    let mut borrow = 0i128;
    for i in 0..4 {
        let diff = i128::from(a[i]) - i128::from(b[i]) - borrow;
        if diff < 0 {
            out[i] = (diff + (1i128 << 64)) as u64;
            borrow = 1;
        } else {
            out[i] = diff as u64;
            borrow = 0;
        }
    }
    (out, borrow != 0)
}

fn add_mod(a: &[u64; 4], b: &[u64; 4], m: &[u64; 4]) -> [u64; 4] {
    let (sum, carry) = u256_add_raw(a, b);
    if carry || u256_cmp(&sum, m) != std::cmp::Ordering::Less {
        u256_sub_raw(&sum, m).0
    } else {
        sum
    }
}

fn sub_mod(a: &[u64; 4], b: &[u64; 4], m: &[u64; 4]) -> [u64; 4] {
    let (diff, borrow) = u256_sub_raw(a, b);
    if borrow {
        u256_add_raw(&diff, m).0
    } else {
        diff
    }
}

fn mul_mod(a: &[u64; 4], b: &[u64; 4], m: &[u64; 4]) -> [u64; 4] {
    let mut res = [0u64; 4];
    let mut cur = *a;
    if u256_cmp(&cur, m) != std::cmp::Ordering::Less {
        cur = u256_sub_raw(&cur, m).0;
    }
    for i in 0..4 {
        for bit in 0..64 {
            if ((b[i] >> bit) & 1) == 1 {
                res = add_mod(&res, &cur, m);
            }
            cur = add_mod(&cur, &cur, m);
        }
    }
    res
}

fn pow_mod(base: &[u64; 4], exp: &[u64; 4], m: &[u64; 4]) -> [u64; 4] {
    let mut res = [1u64, 0, 0, 0];
    let mut cur = *base;
    for i in 0..4 {
        for bit in 0..64 {
            if ((exp[i] >> bit) & 1) == 1 {
                res = mul_mod(&res, &cur, m);
            }
            cur = mul_mod(&cur, &cur, m);
        }
    }
    res
}

fn to_be_bytes(a: &[u64; 4]) -> [u8; 32] {
    let mut out = [0u8; 32];
    for i in 0..4 {
        let be = a[3 - i].to_be_bytes();
        out[i * 8..(i + 1) * 8].copy_from_slice(&be);
    }
    out
}

fn from_be_bytes(bytes: &[u8; 32]) -> [u64; 4] {
    let mut out = [0u64; 4];
    for i in 0..4 {
        let mut chunk = [0u8; 8];
        chunk.copy_from_slice(&bytes[i * 8..(i + 1) * 8]);
        out[3 - i] = u64::from_be_bytes(chunk);
    }
    out
}

#[derive(Clone, Copy)]
struct AffinePt {
    x: [u64; 4],
    y: [u64; 4],
    inf: bool,
}

fn point_double(p: AffinePt) -> AffinePt {
    if p.inf || u256_is_zero(&p.y) {
        return AffinePt {
            x: [0; 4],
            y: [0; 4],
            inf: true,
        };
    }
    let three = [3u64, 0, 0, 0];
    let two = [2u64, 0, 0, 0];
    let x2 = mul_mod(&p.x, &p.x, &P256_P);
    let num = sub_mod(&mul_mod(&three, &x2, &P256_P), &three, &P256_P);
    let den = mul_mod(&two, &p.y, &P256_P);
    let den_inv = pow_mod(&den, &P256_P_MINUS_2, &P256_P);
    let lambda = mul_mod(&num, &den_inv, &P256_P);
    let lambda2 = mul_mod(&lambda, &lambda, &P256_P);
    let two_x = mul_mod(&two, &p.x, &P256_P);
    let x3 = sub_mod(&lambda2, &two_x, &P256_P);
    let y3 = sub_mod(&mul_mod(&lambda, &sub_mod(&p.x, &x3, &P256_P), &P256_P), &p.y, &P256_P);
    AffinePt {
        x: x3,
        y: y3,
        inf: false,
    }
}

fn point_add(p: AffinePt, q: AffinePt) -> AffinePt {
    if p.inf {
        return q;
    }
    if q.inf {
        return p;
    }
    if p.x == q.x {
        if p.y == q.y {
            return point_double(p);
        }
        return AffinePt {
            x: [0; 4],
            y: [0; 4],
            inf: true,
        };
    }
    let num = sub_mod(&q.y, &p.y, &P256_P);
    let den = sub_mod(&q.x, &p.x, &P256_P);
    let den_inv = pow_mod(&den, &P256_P_MINUS_2, &P256_P);
    let lambda = mul_mod(&num, &den_inv, &P256_P);
    let lambda2 = mul_mod(&lambda, &lambda, &P256_P);
    let x3 = sub_mod(&sub_mod(&lambda2, &p.x, &P256_P), &q.x, &P256_P);
    let y3 = sub_mod(&mul_mod(&lambda, &sub_mod(&p.x, &x3, &P256_P), &P256_P), &p.y, &P256_P);
    AffinePt {
        x: x3,
        y: y3,
        inf: false,
    }
}

fn scalar_mul_g(k: &[u64; 4]) -> AffinePt {
    let mut acc = AffinePt {
        x: [0; 4],
        y: [0; 4],
        inf: true,
    };
    let mut addend = AffinePt {
        x: P256_GX,
        y: P256_GY,
        inf: false,
    };
    for i in 0..4 {
        for bit in 0..64 {
            if ((k[i] >> bit) & 1) == 1 {
                acc = point_add(acc, addend);
            }
            addend = point_double(addend);
        }
    }
    acc
}

fn der_int(be: &[u8; 32]) -> Vec<u8> {
    let mut first = 0usize;
    while first < 31 && be[first] == 0 {
        first += 1;
    }
    let slice = &be[first..];
    let mut out = Vec::with_capacity(slice.len() + 3);
    out.push(0x02);
    if (slice[0] & 0x80) != 0 {
        out.push((slice.len() + 1) as u8);
        out.push(0x00);
    } else {
        out.push(slice.len() as u8);
    }
    out.extend_from_slice(slice);
    out
}

pub struct TestWebAuthnDevice {
    pub credential_id: String,
    raw_credential_id: Vec<u8>,
    pub rp_id: String,
    priv_scalar: [u64; 4],
    pub pub_key: P256CosePublicKey,
    sign_counter: u32,
}

impl TestWebAuthnDevice {
    pub fn new(credential_label: &str, rp_id: &str, seed_byte: u64) -> Self {
        let raw_credential_id = credential_label.as_bytes().to_vec();
        let priv_scalar = [
            0x1234_5678_9abc_def0 ^ seed_byte,
            0x0fed_cba9_8765_4321 ^ seed_byte.wrapping_mul(3),
            0x2468_ace0_1357_9bdf,
            0x0000_1111_2222_3333,
        ];
        let pt = scalar_mul_g(&priv_scalar);
        assert!(!pt.inf);
        let pub_key = P256CosePublicKey {
            x: to_be_bytes(&pt.x),
            y: to_be_bytes(&pt.y),
        };
        Self {
            credential_id: encode_base64url(&raw_credential_id),
            raw_credential_id,
            rp_id: rp_id.to_string(),
            priv_scalar,
            pub_key,
            sign_counter: 10,
        }
    }

    pub fn sign_digest(&self, digest: &[u8; 32], nonce_tag: u64) -> Vec<u8> {
        let mut h = Sha256::new();
        h.update(digest);
        h.update(to_be_bytes(&self.priv_scalar));
        h.update(nonce_tag.to_be_bytes());
        let k_bytes: [u8; 32] = h.finalize().into();
        let mut k = from_be_bytes(&k_bytes);
        if u256_cmp(&k, &P256_N) != std::cmp::Ordering::Less {
            k = u256_sub_raw(&k, &P256_N).0;
        }
        if u256_is_zero(&k) {
            k[0] = 1;
        }
        let kp = scalar_mul_g(&k);
        assert!(!kp.inf);
        let mut r = kp.x;
        if u256_cmp(&r, &P256_N) != std::cmp::Ordering::Less {
            r = u256_sub_raw(&r, &P256_N).0;
        }
        let z_raw = from_be_bytes(digest);
        let z = if u256_cmp(&z_raw, &P256_N) != std::cmp::Ordering::Less {
            u256_sub_raw(&z_raw, &P256_N).0
        } else {
            z_raw
        };
        let rd = mul_mod(&r, &self.priv_scalar, &P256_N);
        let sum = add_mod(&z, &rd, &P256_N);
        let k_inv = pow_mod(&k, &P256_N_MINUS_2, &P256_N);
        let s = mul_mod(&k_inv, &sum, &P256_N);
        let mut r_der = der_int(&to_be_bytes(&r));
        let mut s_der = der_int(&to_be_bytes(&s));
        let mut out = vec![0x30, (r_der.len() + s_der.len()) as u8];
        out.append(&mut r_der);
        out.append(&mut s_der);
        assert!(
            p256_verify_es256_digest(&self.pub_key.x, &self.pub_key.y, digest, &out)
                .expect("self-verify test ECDSA signature"),
            "test P-256 signature must verify"
        );
        out
    }

    pub fn build_registration(&mut self, challenge_b64: &str) -> WebAuthnAssertionWire {
        let cose = encode_p256_cose_key(&self.pub_key).expect("encode cose");
        let client_json = format!(
            r#"{{"type":"webauthn.create","challenge":"{}","origin":"https://{}"}}"#,
            challenge_b64, self.rp_id
        );
        self.sign_counter += 1;
        let mut auth_data = Vec::new();
        let rp_hash: [u8; 32] = Sha256::digest(self.rp_id.as_bytes()).into();
        auth_data.extend_from_slice(&rp_hash);
        auth_data.push(0x41); // UP | AT
        auth_data.extend_from_slice(&self.sign_counter.to_be_bytes());
        auth_data.extend_from_slice(&[0xaa; 16]); // AAGUID
        let cred_id_bytes = &self.raw_credential_id;
        auth_data.extend_from_slice(&(cred_id_bytes.len() as u16).to_be_bytes());
        auth_data.extend_from_slice(cred_id_bytes);
        auth_data.extend_from_slice(&cose);

        let att = cbor_encode_canonical(&CborValue::Map(vec![
            (
                CborValue::Text("fmt".to_string()),
                CborValue::Text("none".to_string()),
            ),
            (
                CborValue::Text("authData".to_string()),
                CborValue::Bytes(auth_data.clone()),
            ),
            (
                CborValue::Text("attStmt".to_string()),
                CborValue::Map(Vec::new()),
            ),
        ]))
        .expect("encode attestation CBOR");

        WebAuthnAssertionWire {
            credential_id: self.credential_id.clone(),
            client_data_json_b64: encode_base64url(client_json.as_bytes()),
            authenticator_data_b64: encode_base64url(&auth_data),
            signature_b64: String::new(),
            attestation_object_b64: Some(encode_base64url(&att)),
            public_key_cose_b64: Some(encode_base64url(&cose)),
        }
    }

    pub fn build_assertion(
        &mut self,
        challenge_b64: &str,
        origin_override: Option<&str>,
        rp_id_override: Option<&str>,
        user_present: bool,
    ) -> WebAuthnAssertionWire {
        let origin = origin_override
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                if self.rp_id == "localhost" {
                    "http://localhost:43123".to_string()
                } else {
                    format!("https://{}", self.rp_id)
                }
            });
        let effective_rp = rp_id_override.unwrap_or(&self.rp_id);
        let client_json = format!(
            r#"{{"type":"webauthn.get","challenge":"{}","origin":"{}"}}"#,
            challenge_b64, origin
        );
        self.sign_counter += 1;
        let mut auth_data = Vec::new();
        let rp_hash: [u8; 32] = Sha256::digest(effective_rp.as_bytes()).into();
        auth_data.extend_from_slice(&rp_hash);
        auth_data.push(if user_present { 0x05 } else { 0x00 }); // UP | UV vs UP=0
        auth_data.extend_from_slice(&self.sign_counter.to_be_bytes());

        let client_hash: [u8; 32] = Sha256::digest(client_json.as_bytes()).into();
        let mut signed = Vec::with_capacity(auth_data.len() + 32);
        signed.extend_from_slice(&auth_data);
        signed.extend_from_slice(&client_hash);
        let digest: [u8; 32] = Sha256::digest(&signed).into();
        let sig = self.sign_digest(&digest, u64::from(self.sign_counter));

        WebAuthnAssertionWire {
            credential_id: self.credential_id.clone(),
            client_data_json_b64: encode_base64url(client_json.as_bytes()),
            authenticator_data_b64: encode_base64url(&auth_data),
            signature_b64: encode_base64url(&sig),
            attestation_object_b64: None,
            public_key_cose_b64: None,
        }
    }
}
