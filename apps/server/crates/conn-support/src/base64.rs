//! Base64 (RFC 4648): standard with padding, as in `data:` URLs and image blocks, and base64url
//! without padding, as in signed URL tokens.

use base64::{
    Engine as _, alphabet,
    engine::{
        DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig,
        general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    },
};

const STANDARD_DECODE: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::RequireNone),
);

const URL_SAFE_DECODE: GeneralPurpose = GeneralPurpose::new(
    &alphabet::URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::RequireNone),
);

/// Standard base64 with `=` padding.
pub fn encode(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Base64url without padding.
pub fn url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Standard base64 with padding; `None` when the length is not a multiple of 4 or a character
/// is outside the alphabet. Allows nonzero trailing bits and excess trailing `=` padding when the
/// total length is a multiple of 4, matching legacy wire parity.
pub fn decode(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(4) {
        return None;
    }
    STANDARD_DECODE.decode(text.trim_end_matches('=')).ok()
}

/// Base64url, with or without trailing `=` padding (including partial or excess trailing `=`);
/// `None` for a character outside the alphabet or an impossible length.
pub fn url_decode(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_DECODE.decode(text.trim_end_matches('=')).ok()
}

#[cfg(test)]
mod tests {
    use super::{decode, encode, url_decode, url_encode};

    #[test]
    fn standard_matches_rfc_4648() {
        for (plain, coded) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(encode(plain.as_bytes()), coded, "encode {plain:?}");
            assert_eq!(
                decode(coded),
                Some(plain.as_bytes().to_vec()),
                "decode {coded:?}"
            );
        }
        assert_eq!(encode(&[0xfb, 0xff]), "+/8=");
        assert_eq!(decode("aGk="), Some(b"hi".to_vec()));
        assert_eq!(decode("aGk"), None, "unpadded");
        assert_eq!(decode("a-k="), None, "url-safe symbol");
    }

    #[test]
    fn url_safe_round_trips_without_padding() {
        for len in 0..10u8 {
            let bytes: Vec<u8> = (0..len)
                .map(|i| i.wrapping_mul(37).wrapping_add(250))
                .collect();
            let coded = url_encode(&bytes);
            assert!(!coded.contains('='), "no padding in {coded}");
            assert_eq!(url_decode(&coded), Some(bytes));
        }
        assert_eq!(url_encode(&[0xfb, 0xff]), "-_8");
        assert_eq!(
            url_decode("-_8="),
            Some(vec![0xfb, 0xff]),
            "padding is accepted"
        );
        assert_eq!(url_decode("+/8"), None, "standard symbols");
        assert_eq!(url_decode("a"), None, "impossible length");
    }

    #[test]
    fn decode_allows_nonzero_trailing_bits_and_keeps_length_checks() {
        assert_eq!(
            decode("Zh=="),
            Some(b"f".to_vec()),
            "nonzero trailing bits must decode for legacy wire parity"
        );
        assert_eq!(
            decode("Zm9="),
            Some(b"fo".to_vec()),
            "nonzero trailing bits in 3-char block must decode"
        );
        assert_eq!(decode("Zg="), None, "length not multiple of 4");
        assert_eq!(decode("Zg==="), None, "excess padding breaks multiple of 4");
        assert_eq!(
            decode("Zm9v===="),
            Some(b"foo".to_vec()),
            "over-padded input with multiple-of-4 length matches legacy parity"
        );
        assert_eq!(decode("Z==="), None, "impossible data length");
        assert_eq!(decode("Zg=a"), None, "interior padding is invalid");
    }

    #[test]
    fn url_decode_accepts_lenient_trailing_padding_and_trailing_bits() {
        assert_eq!(
            url_decode("Zg="),
            Some(b"f".to_vec()),
            "partial trailing padding is trimmed"
        );
        assert_eq!(
            url_decode("Zg==="),
            Some(b"f".to_vec()),
            "excess trailing padding is trimmed"
        );
        assert_eq!(
            url_decode("-_8==="),
            Some(vec![0xfb, 0xff]),
            "url-safe excess trailing padding is trimmed"
        );
        assert_eq!(
            url_decode("Zh=="),
            Some(b"f".to_vec()),
            "url-safe nonzero trailing bits with padding"
        );
        assert_eq!(
            url_decode("Zh"),
            Some(b"f".to_vec()),
            "url-safe nonzero trailing bits without padding"
        );
        assert_eq!(url_decode("Z=g"), None, "interior padding is rejected");
        assert_eq!(
            url_decode("a==="),
            None,
            "impossible trimmed length is rejected"
        );
    }
}
