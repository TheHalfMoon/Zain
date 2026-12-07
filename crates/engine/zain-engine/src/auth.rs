use sha2::{Digest, Sha256};

/// Constant-time slice equality check over SHA-256 digests so comparison timing
/// never leaks token length or prefix matches.
pub fn constant_time_eq(expected: &str, provided: &str) -> bool {
    if expected.is_empty() || provided.is_empty() {
        return false;
    }
    let expected_digest = Sha256::digest(expected.as_bytes());
    let provided_digest = Sha256::digest(provided.as_bytes());
    let mut diff: u8 = 0;
    for (a, b) in expected_digest.iter().zip(provided_digest.iter()) {
        diff |= a ^ b;
    }
    // Note: distinct strings do not collide under SHA-256; also verify exact length match
    // without early-return branching.
    let len_diff = expected.len() ^ provided.len();
    diff == 0 && len_diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_accepts_exact_and_rejects_mismatches() {
        assert!(constant_time_eq("abc123", "abc123"));
        assert!(!constant_time_eq("abc123", "abc124"));
        assert!(!constant_time_eq("abc123", "abc12"));
        assert!(!constant_time_eq("abc123", ""));
        assert!(!constant_time_eq("", "abc123"));
        assert!(!constant_time_eq("", ""));
    }
}
