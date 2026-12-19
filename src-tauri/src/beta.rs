use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub const BETA_PORTAL_URL: &str = "https://nullsh4ard.github.io/beta";
pub const BETA_SALT: &str = "nullshard-beta-v1:";
// Salted SHA-256 hash of the NullShard Beta 6-letter access code.
// The plaintext code is never stored in the app or website source.
pub const BETA_HASH: &str = "f231aeece0e7120052a646a67c8f454b0af46d91afa37a22f00b211382835b52";

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        let pair = &hex[i * 2..i * 2 + 2];
        *slot = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(out)
}

pub fn verify_beta_code(raw_code: &str) -> bool {
    let normalized: String = raw_code
        .trim()
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_alphabetic())
        .collect();
    if normalized.len() != 6 || normalized != raw_code.trim().to_uppercase() {
        return false;
    }

    let mut hasher = Sha256::new();
    hasher.update(BETA_SALT.as_bytes());
    hasher.update(normalized.as_bytes());
    let actual = hasher.finalize();

    let Some(expected) = decode_hex_32(BETA_HASH) else {
        return false;
    };

    actual.as_slice().ct_eq(&expected).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_codes() {
        assert!(!verify_beta_code(""));
        assert!(!verify_beta_code("ABC"));
        assert!(!verify_beta_code("ABCDEF"));
        assert!(!verify_beta_code("123456"));
        assert!(!verify_beta_code("ABC123"));
        assert!(!verify_beta_code("ABCDEFG"));
    }

    #[test]
    fn hex_hash_has_valid_length() {
        assert!(decode_hex_32(BETA_HASH).is_some());
    }
}
