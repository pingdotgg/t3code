//! Building blocks the contract types in `generated.rs` use. Hand-written.

use serde::de::{self, Deserializer, Unexpected};
use serde::{Deserialize, Serialize, Serializer};

/// Any JSON value. Used for `Schema.Json`/`Unknown`/`Defect` and for shapes the generator could
/// not map exactly (listed in `generated/report.json`).
pub type Json = serde_json::Value;

/// A shape the generator could not map exactly. It keeps the raw JSON so nothing is lost; each
/// use is listed under `opaque` in `generated/report.json`.
pub type Opaque = serde_json::Value;

/// A JSON object with free keys (`Schema.Record`).
pub type Map<K, V> = std::collections::BTreeMap<K, V>;

/// `Schema.Never`: no value decodes. Methods without a typed error use it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Never {}

/// `Schema.Number` without `isFinite`/`isInt`. JSON has no NaN or infinities, so Effect's JSON
/// codec writes them as the strings `"NaN"`, `"Infinity"` and `"-Infinity"`.
#[derive(Clone, Copy, Debug, Default, PartialEq, PartialOrd)]
pub struct JsNumber(pub f64);

impl Serialize for JsNumber {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let v = self.0;
        if v.is_nan() {
            s.serialize_str("NaN")
        } else if v.is_infinite() {
            s.serialize_str(if v > 0.0 { "Infinity" } else { "-Infinity" })
        } else {
            v.serialize(s)
        }
    }
}

impl<'de> Deserialize<'de> for JsNumber {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> de::Visitor<'de> for V {
            type Value = JsNumber;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a number, \"NaN\", \"Infinity\" or \"-Infinity\"")
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<JsNumber, E> {
                Ok(JsNumber(v))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<JsNumber, E> {
                Ok(JsNumber(v as f64))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<JsNumber, E> {
                Ok(JsNumber(v as f64))
            }
            fn visit_i128<E: de::Error>(self, v: i128) -> Result<JsNumber, E> {
                Ok(JsNumber(v as f64))
            }
            fn visit_u128<E: de::Error>(self, v: u128) -> Result<JsNumber, E> {
                Ok(JsNumber(v as f64))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<JsNumber, E> {
                match v {
                    "NaN" => Ok(JsNumber(f64::NAN)),
                    "Infinity" => Ok(JsNumber(f64::INFINITY)),
                    "-Infinity" => Ok(JsNumber(f64::NEG_INFINITY)),
                    _ => Err(E::invalid_value(Unexpected::Str(v), &self)),
                }
            }
            // Under `serde_json`'s `arbitrary_precision` feature, `#[serde(flatten)]` buffers
            // numbers through `deserialize_any` as a single-key `"$serde_json::private::Number"`
            // map holding the raw JSON number text.
            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<JsNumber, A::Error> {
                let Some(key) = map.next_key::<String>()? else {
                    return Err(de::Error::invalid_type(Unexpected::Map, &self));
                };
                if key != "$serde_json::private::Number" {
                    return Err(de::Error::invalid_type(Unexpected::Map, &self));
                }
                let raw: String = map.next_value()?;
                if map.next_key::<de::IgnoredAny>()?.is_some() {
                    return Err(de::Error::invalid_type(Unexpected::Map, &self));
                }
                raw.parse::<f64>()
                    .map(JsNumber)
                    .map_err(|_| de::Error::invalid_value(Unexpected::Str(&raw), &self))
            }
        }
        d.deserialize_any(V)
    }
}

#[doc(hidden)]
pub fn expect_literal<'de, D: Deserializer<'de>>(
    d: D,
    expected: &serde_json::Value,
) -> Result<(), D::Error> {
    let got = serde_json::Value::deserialize(d)?;
    if &got == expected {
        Ok(())
    } else {
        Err(de::Error::custom(format_args!(
            "expected {expected}, got {got}"
        )))
    }
}

/// A type with exactly one value, such as the `"thread.create"` in `type: "thread.create"`.
macro_rules! literal {
    ($name:ident = $value:literal) => {
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub struct $name;

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                serde::Serialize::serialize(&$value, s)
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                $crate::support::expect_literal(d, &serde_json::json!($value)).map(|()| $name)
            }
        }
    };
}
pub(crate) use literal;

/// An Effect union of structs told apart by one string field. Each variant's struct keeps that
/// field (as a `lit` type), so a struct also encodes correctly on its own.
///
/// `dispatch` maps tag values to the members to try, in contract order. `fallback` members have a
/// plain-string tag (forward-compatible unions); they are tried only for tags no member names.
macro_rules! tagged_union {
    (
        $name:ident, $tag:literal,
        variants { $($variant:ident($ty:ty)),* $(,)? },
        dispatch { $($($value:literal)|+ => [$($dv:ident($dty:ty)),+]),* $(,)? },
        fallback [$($fv:ident($fty:ty)),* $(,)?]
    ) => {
        #[derive(Clone, Debug, PartialEq)]
        pub enum $name {
            $($variant($ty)),*
        }

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                match self {
                    $(Self::$variant(v) => serde::Serialize::serialize(v, s)),*
                }
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                use serde::de::Error;
                let value = <serde_json::Value as serde::Deserialize>::deserialize(d)?;
                // Each failed member keeps the first error (`first.or`), without a `mut` that is
                // unused when a union has no fallback members.
                let first_error: Option<serde_json::Error> =
                    match value.get($tag).and_then(serde_json::Value::as_str) {
                        $(Some($($value)|+) => {
                            let first: Option<serde_json::Error> = None;
                            $(let first = match <$dty as serde::Deserialize>::deserialize(&value) {
                                Ok(v) => return Ok(Self::$dv(v)),
                                Err(e) => first.or(Some(e)),
                            };)+
                            first
                        })*
                        _ => {
                            let first: Option<serde_json::Error> = None;
                            $(let first = match <$fty as serde::Deserialize>::deserialize(&value) {
                                Ok(v) => return Ok(Self::$fv(v)),
                                Err(e) => first.or(Some(e)),
                            };)*
                            first
                        }
                    };
                Err(match first_error {
                    Some(e) => D::Error::custom(e),
                    None => D::Error::custom(format_args!(
                        concat!(stringify!($name), ": unknown `", $tag, "` {}"),
                        value.get($tag).unwrap_or(&serde_json::Value::Null)
                    )),
                })
            }
        }
    };
}
pub(crate) use tagged_union;

/// An Effect union of structs without a tag, where each member has a required key no other
/// member has. The first member whose key is present decodes the value.
macro_rules! keyed_union {
    ($name:ident, { $($key:literal => $variant:ident($ty:ty)),* $(,)? }) => {
        #[derive(Clone, Debug, PartialEq)]
        pub enum $name {
            $($variant($ty)),*
        }

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                match self {
                    $(Self::$variant(v) => serde::Serialize::serialize(v, s)),*
                }
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                use serde::de::Error;
                let value = <serde_json::Value as serde::Deserialize>::deserialize(d)?;
                $(if value.get($key).is_some() {
                    return <$ty as serde::Deserialize>::deserialize(&value).map(Self::$variant).map_err(D::Error::custom);
                })*
                Err(D::Error::custom(concat!(stringify!($name), ": no known key")))
            }
        }
    };
}
pub(crate) use keyed_union;

/// A union of number literals, such as `30 | 60`.
macro_rules! number_literals {
    ($name:ident, { $($variant:ident = $value:literal),* $(,)? }) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum $name {
            $($variant),*
        }

        impl $name {
            pub fn value(self) -> f64 {
                match self {
                    $(Self::$variant => $value),*
                }
            }
        }

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let v = self.value();
                if v.fract() == 0.0 { s.serialize_i64(v as i64) } else { s.serialize_f64(v) }
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                use serde::de::Error;
                let v = <f64 as serde::Deserialize>::deserialize(d)?;
                $(if v == $value { return Ok(Self::$variant); })*
                Err(D::Error::custom(format_args!(concat!(stringify!($name), ": unexpected {}"), v)))
            }
        }
    };
}
pub(crate) use number_literals;

/// An Effect union whose members have different JSON kinds (string, number, object, ...).
macro_rules! kind_union {
    ($name:ident, { $($kind:ident => $variant:ident($ty:ty)),* $(,)? }) => {
        #[derive(Clone, Debug, PartialEq)]
        pub enum $name {
            $($variant($ty)),*
        }

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                match self {
                    $(Self::$variant(v) => serde::Serialize::serialize(v, s)),*
                }
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                use serde::de::Error;
                let value = <serde_json::Value as serde::Deserialize>::deserialize(d)?;
                let kind = $crate::support::kind_of(&value);
                $(if kind == stringify!($kind) {
                    return serde_json::from_value(value).map(Self::$variant).map_err(D::Error::custom);
                })*
                Err(D::Error::custom(format_args!(
                    concat!("no variant of ", stringify!($name), " takes a JSON {}"),
                    kind
                )))
            }
        }
    };
}
pub(crate) use kind_union;

#[doc(hidden)]
pub fn kind_of(value: &serde_json::Value) -> &'static str {
    match value {
        serde_json::Value::Null => "null",
        serde_json::Value::Bool(_) => "bool",
        serde_json::Value::Number(_) => "number",
        serde_json::Value::String(_) => "string",
        serde_json::Value::Array(_) => "array",
        serde_json::Value::Object(_) => "object",
    }
}

/// `Schema.optional(Schema.NullOr(T))`: a missing key is `None`, `null` is `Some(None)`.
pub mod double_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<T: Serialize, S: Serializer>(
        value: &Option<Option<T>>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        match value {
            Some(inner) => inner.serialize(s),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(d).map(Some)
    }
}

/// `Option<serde_json::Value>` where an explicit JSON `null` decodes as `Some(Value::Null)`
/// while an absent key (via `#[serde(default)]`) decodes as `None`.
pub mod optional_json {
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<serde_json::Value>, D::Error> {
        serde_json::Value::deserialize(d).map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::JsNumber;
    use crate::{
        ClientServerSettingsPatchProjectSettingsOverridesValue,
        ServerSettingsProjectSettingsOverridesValue,
    };

    #[test]
    fn js_number_deserializes_numbers_special_strings_and_private_number_map() {
        let float: JsNumber = serde_json::from_str("7.5").expect("float decodes");
        assert_eq!(float, JsNumber(7.5), "float value");

        let int: JsNumber = serde_json::from_str("-42").expect("negative integer decodes");
        assert_eq!(int, JsNumber(-42.0), "negative integer value");

        let nan: JsNumber = serde_json::from_str("\"NaN\"").expect("NaN string decodes");
        assert!(nan.0.is_nan(), "NaN string produces NaN");

        let inf: JsNumber = serde_json::from_str("\"Infinity\"").expect("Infinity decodes");
        assert_eq!(inf, JsNumber(f64::INFINITY), "Infinity value");

        let neg_inf: JsNumber = serde_json::from_str("\"-Infinity\"").expect("-Infinity decodes");
        assert_eq!(neg_inf, JsNumber(f64::NEG_INFINITY), "-Infinity value");

        let neg_zero: JsNumber = serde_json::from_str("-0").expect("negative zero decodes");
        assert_eq!(neg_zero, JsNumber(0.0), "negative zero numeric value");
        assert!(
            neg_zero.0.is_sign_negative(),
            "negative zero keeps negative sign"
        );

        let over_u64_val: serde_json::Value =
            serde_json::from_str("18446744073709551616").expect("over-u64 JSON parses");
        let over_u64: JsNumber =
            serde_json::from_value(over_u64_val).expect("over-u64 decodes from Value");
        assert_eq!(over_u64, JsNumber(18446744073709551616.0), "over-u64 value");

        let under_i64_val: serde_json::Value =
            serde_json::from_str("-9223372036854775809").expect("under-i64 JSON parses");
        let under_i64: JsNumber =
            serde_json::from_value(under_i64_val).expect("under-i64 decodes from Value");
        assert_eq!(
            under_i64,
            JsNumber(-9223372036854775809.0),
            "under-i64 value"
        );

        let huge_int_val: serde_json::Value =
            serde_json::from_str("999999999999999999999999999999999999999")
                .expect("huge integer JSON parses");
        let huge_int: JsNumber =
            serde_json::from_value(huge_int_val).expect("huge integer decodes from Value");
        assert_eq!(huge_int, JsNumber(1e39), "huge integer value");

        for (raw, expected) in [
            ("0.5", 0.5),
            ("7.5", 7.5),
            ("0", 0.0),
            ("-0", -0.0),
            ("-42", -42.0),
            ("1.25e2", 125.0),
            ("18446744073709551616", 18446744073709551616.0),
            ("-9223372036854775809", -9223372036854775809.0),
            ("999999999999999999999999999999999999999", 1e39),
        ] {
            let input = format!(r#"{{"$serde_json::private::Number":"{raw}"}}"#);
            let decoded: JsNumber =
                serde_json::from_str(&input).expect("private number map decodes");
            assert_eq!(decoded, JsNumber(expected), "private number map for {raw}");
            if raw == "-0" {
                assert!(
                    decoded.0.is_sign_negative(),
                    "private number map preserves -0 sign"
                );
            }
        }

        for bad in [
            r#"{}"#,
            r#"{"other":"7.5"}"#,
            r#"{"$serde_json::private::Number":"7.5","extra":"1"}"#,
            r#"{"$serde_json::private::Number":"not-a-number"}"#,
            r#"{"$serde_json::private::Number":7.5}"#,
        ] {
            assert!(
                serde_json::from_str::<JsNumber>(bad).is_err(),
                "invalid map must fail: {bad}"
            );
        }
    }

    #[test]
    fn flattened_project_overrides_decode_float_js_number() {
        let direct: ServerSettingsProjectSettingsOverridesValue =
            serde_json::from_str(r#"{"sidebarAutoSettleAfterDays":7.5,"extraKey":true}"#)
                .expect("overrides with float decode");
        assert_eq!(
            direct.sidebar_auto_settle_after_days,
            Some(Some(JsNumber(7.5))),
            "direct float field"
        );
        assert_eq!(
            direct.extra.get("extraKey"),
            Some(&serde_json::Value::Bool(true)),
            "flattened extra field preserved"
        );

        let arbitrary_precision_shape: ServerSettingsProjectSettingsOverridesValue =
            serde_json::from_str(
                r#"{"sidebarAutoSettleAfterDays":{"$serde_json::private::Number":"7.5"}}"#,
            )
            .expect("overrides with arbitrary_precision number map decode");
        assert_eq!(
            arbitrary_precision_shape.sidebar_auto_settle_after_days,
            Some(Some(JsNumber(7.5))),
            "private number map inside flattened overrides"
        );

        let patch: ClientServerSettingsPatchProjectSettingsOverridesValue = serde_json::from_str(
            r#"{"sidebarAutoSettleAfterDays":{"$serde_json::private::Number":"3.25"}}"#,
        )
        .expect("patch overrides with arbitrary_precision number map decode");
        assert_eq!(
            patch.sidebar_auto_settle_after_days,
            Some(Some(JsNumber(3.25))),
            "private number map inside flattened patch overrides"
        );
    }
}
