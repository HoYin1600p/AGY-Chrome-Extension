//! Generation-fenced and opaque protocol identifier newtypes.
//!
//! All `u64` generation counters and sequence numbers are represented on the
//! wire as canonical decimal strings so JavaScript callers never lose integer
//! precision past `Number.MAX_SAFE_INTEGER`. Numeric wire counters use
//! [`SafeU64`], enforcing `0..=9_007_199_254_740_991` identically in Rust and
//! JSON Schema / Ajv.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::cmp::Ordering;
use std::fmt;
use std::str::FromStr;
use thiserror::Error;
use uuid::Uuid;

const MAX_TOKEN_LEN: usize = 128;

/// Maximum unsigned integer exactly representable as a JavaScript IEEE-754 `number` (`2^53 - 1`).
pub const MAX_SAFE_INT: u64 = 9_007_199_254_740_991;

/// Exact canonical decimal regex matching `0..=18446744073709551615` (`u64::MAX`).
pub const U64_DECIMAL_PATTERN: &str = concat!(
    "^(?:0|[1-9][0-9]{0,18}|",
    "1[0-7][0-9]{18}|",
    "18[0-3][0-9]{17}|",
    "184[0-3][0-9]{16}|",
    "1844[0-5][0-9]{15}|",
    "18446[0-6][0-9]{14}|",
    "184467[0-3][0-9]{13}|",
    "1844674[0-3][0-9]{12}|",
    "184467440[0-6][0-9]{10}|",
    "1844674407[0-2][0-9]{9}|",
    "18446744073[0-6][0-9]{8}|",
    "1844674407370[0-8][0-9]{6}|",
    "18446744073709[0-4][0-9]{5}|",
    "184467440737095[0-4][0-9]{4}|",
    "18446744073709550[0-9]{3}|",
    "18446744073709551[0-5][0-9]{2}|",
    "1844674407370955160[0-9]|",
    "1844674407370955161[0-5])$",
);

/// Exact canonical regex matching `@e` followed by `1..=18446744073709551615`.
pub const ELEMENT_REF_PATTERN: &str = concat!(
    "^@e(?:[1-9][0-9]{0,18}|",
    "1[0-7][0-9]{18}|",
    "18[0-3][0-9]{17}|",
    "184[0-3][0-9]{16}|",
    "1844[0-5][0-9]{15}|",
    "18446[0-6][0-9]{14}|",
    "184467[0-3][0-9]{13}|",
    "1844674[0-3][0-9]{12}|",
    "184467440[0-6][0-9]{10}|",
    "1844674407[0-2][0-9]{9}|",
    "18446744073[0-6][0-9]{8}|",
    "1844674407370[0-8][0-9]{6}|",
    "18446744073709[0-4][0-9]{5}|",
    "184467440737095[0-4][0-9]{4}|",
    "18446744073709550[0-9]{3}|",
    "18446744073709551[0-5][0-9]{2}|",
    "1844674407370955160[0-9]|",
    "1844674407370955161[0-5])$",
);

/// Lowercase 64-character hex regex (SHA-256 / 256-bit nonces and HMAC proofs).
pub const HEX64_PATTERN: &str = r"^[0-9a-f]{64}$";

/// Validation error returned when parsing or constructing a protocol ID or counter.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum IdError {
    #[error("{kind} must not be empty")]
    Empty { kind: &'static str },
    #[error("{kind} exceeds maximum length of {max} bytes")]
    TooLong { kind: &'static str, max: usize },
    #[error("{kind} contains invalid characters: {value:?}")]
    InvalidFormat { kind: &'static str, value: String },
    #[error("{kind} is not a canonical unsigned 64-bit decimal integer: {value:?}")]
    InvalidGeneration { kind: &'static str, value: String },
    #[error("{kind} overflowed u64")]
    GenerationOverflow { kind: &'static str },
    #[error("SafeU64 value {value} exceeds MAX_SAFE_INT ({MAX_SAFE_INT})")]
    SafeIntOverflow { value: u64 },
}

/// Unsigned integer serialized as a JSON number and bounded to `0..=MAX_SAFE_INT`
/// so Rust and JavaScript/Ajv share identical numeric acceptance limits.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SafeU64(u64);

impl SafeU64 {
    /// Construct a `SafeU64` after verifying `value <= MAX_SAFE_INT`.
    pub const fn new(value: u64) -> Result<Self, IdError> {
        if value > MAX_SAFE_INT {
            return Err(IdError::SafeIntOverflow { value });
        }
        Ok(Self(value))
    }

    /// Return the wrapped integer value.
    #[must_use]
    pub const fn get(self) -> u64 {
        self.0
    }
}

impl fmt::Display for SafeU64 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl FromStr for SafeU64 {
    type Err = IdError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let value = s.parse::<u64>().map_err(|_| IdError::InvalidGeneration {
            kind: "SafeU64",
            value: s.to_owned(),
        })?;
        Self::new(value)
    }
}

impl TryFrom<u64> for SafeU64 {
    type Error = IdError;

    fn try_from(value: u64) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<SafeU64> for u64 {
    fn from(value: SafeU64) -> Self {
        value.0
    }
}

impl Serialize for SafeU64 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u64(self.0)
    }
}

impl<'de> Deserialize<'de> for SafeU64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u64::deserialize(deserializer)?;
        Self::new(value).map_err(serde::de::Error::custom)
    }
}

#[cfg(feature = "schema-gen")]
impl schemars::JsonSchema for SafeU64 {
    fn schema_name() -> std::borrow::Cow<'static, str> {
        std::borrow::Cow::Borrowed("SafeU64")
    }

    fn json_schema(_generator: &mut schemars::SchemaGenerator) -> schemars::Schema {
        schemars::json_schema!({
            "type": "integer",
            "minimum": 0,
            "maximum": MAX_SAFE_INT
        })
    }
}

fn validate_safe_token(kind: &'static str, value: &str) -> Result<(), IdError> {
    if value.is_empty() {
        return Err(IdError::Empty { kind });
    }
    if value.len() > MAX_TOKEN_LEN {
        return Err(IdError::TooLong {
            kind,
            max: MAX_TOKEN_LEN,
        });
    }
    let mut bytes = value.bytes();
    let first = bytes.next().unwrap_or_default();
    if !first.is_ascii_alphanumeric() {
        return Err(IdError::InvalidFormat {
            kind,
            value: value.to_owned(),
        });
    }
    if !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':')) {
        return Err(IdError::InvalidFormat {
            kind,
            value: value.to_owned(),
        });
    }
    Ok(())
}

fn validate_profile_id(value: &str) -> Result<(), IdError> {
    const KIND: &str = "ProfileId";
    if value.is_empty() {
        return Err(IdError::Empty { kind: KIND });
    }
    if value.len() > MAX_TOKEN_LEN {
        return Err(IdError::TooLong {
            kind: KIND,
            max: MAX_TOKEN_LEN,
        });
    }
    let mut bytes = value.bytes();
    let first = bytes.next().unwrap_or_default();
    if !first.is_ascii_alphanumeric() {
        return Err(IdError::InvalidFormat {
            kind: KIND,
            value: value.to_owned(),
        });
    }
    if !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) {
        return Err(IdError::InvalidFormat {
            kind: KIND,
            value: value.to_owned(),
        });
    }
    Ok(())
}

fn validate_element_ref(value: &str) -> Result<(), IdError> {
    const KIND: &str = "ElementRef";
    if value.is_empty() {
        return Err(IdError::Empty { kind: KIND });
    }
    let Some(digits) = value.strip_prefix("@e") else {
        return Err(IdError::InvalidFormat {
            kind: KIND,
            value: value.to_owned(),
        });
    };
    if digits.is_empty() || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(IdError::InvalidFormat {
            kind: KIND,
            value: value.to_owned(),
        });
    }
    if digits.parse::<u64>().is_err() {
        return Err(IdError::InvalidFormat {
            kind: KIND,
            value: value.to_owned(),
        });
    }
    Ok(())
}

fn validate_generation_str(kind: &'static str, value: &str) -> Result<u64, IdError> {
    if value.is_empty() {
        return Err(IdError::Empty { kind });
    }
    if value.len() > 1 && value.starts_with('0') {
        return Err(IdError::InvalidGeneration {
            kind,
            value: value.to_owned(),
        });
    }
    if !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(IdError::InvalidGeneration {
            kind,
            value: value.to_owned(),
        });
    }
    value
        .parse::<u64>()
        .map_err(|_| IdError::InvalidGeneration {
            kind,
            value: value.to_owned(),
        })
}

fn cmp_canonical_decimal(lhs: &str, rhs: &str) -> Ordering {
    lhs.len().cmp(&rhs.len()).then_with(|| lhs.cmp(rhs))
}

macro_rules! define_string_id {
    (
        $(#[$doc:meta])*
        $name:ident,
        validator = $validator:expr,
        pattern = $pattern:expr,
        prefix = $prefix:expr
    ) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
        #[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
        pub struct $name(
            #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = $pattern)))]
            String,
        );

        impl $name {
            /// Validate and construct a new identifier from a string.
            pub fn new(value: impl Into<String>) -> Result<Self, IdError> {
                let s = value.into();
                ($validator)(&s)?;
                Ok(Self(s))
            }

            /// Generate a fresh random identifier using UUID v4.
            #[must_use]
            pub fn generate() -> Self {
                Self(format!("{}{}", $prefix, Uuid::new_v4().simple()))
            }

            /// Borrow the underlying identifier string.
            #[must_use]
            pub fn as_str(&self) -> &str {
                &self.0
            }

            /// Consume and return the underlying string.
            #[must_use]
            pub fn into_inner(self) -> String {
                self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl FromStr for $name {
            type Err = IdError;

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::new(s)
            }
        }

        impl TryFrom<String> for $name {
            type Error = IdError;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::new(value)
            }
        }

        impl From<$name> for String {
            fn from(id: $name) -> Self {
                id.0
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let s = String::deserialize(deserializer)?;
                Self::new(s).map_err(serde::de::Error::custom)
            }
        }
    };
}

macro_rules! define_generation_id {
    (
        $(#[$doc:meta])*
        $name:ident
    ) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Eq, Hash)]
        #[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
        pub struct $name(
            #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = U64_DECIMAL_PATTERN)))]
            String,
        );

        impl $name {
            /// Construct a generation counter from a `u64`.
            #[must_use]
            pub fn from_u64(value: u64) -> Self {
                Self(value.to_string())
            }

            /// Validate and construct a generation counter from a canonical decimal string.
            pub fn new(value: impl Into<String>) -> Result<Self, IdError> {
                let s = value.into();
                validate_generation_str(stringify!($name), &s)?;
                Ok(Self(s))
            }

            /// Borrow the underlying decimal string.
            #[must_use]
            pub fn as_str(&self) -> &str {
                &self.0
            }

            /// Parse the underlying counter as a `u64`.
            pub fn to_u64(&self) -> Result<u64, IdError> {
                validate_generation_str(stringify!($name), &self.0)
            }

            /// Return the next generation counter (`self + 1`).
            pub fn next(&self) -> Result<Self, IdError> {
                let current = self.to_u64()?;
                let next = current.checked_add(1).ok_or(IdError::GenerationOverflow {
                    kind: stringify!($name),
                })?;
                Ok(Self::from_u64(next))
            }

            /// Consume and return the underlying string.
            #[must_use]
            pub fn into_inner(self) -> String {
                self.0
            }
        }

        impl Ord for $name {
            fn cmp(&self, other: &Self) -> Ordering {
                // Canonical decimal strings without leading zeros sort identically to u64.
                cmp_canonical_decimal(&self.0, &other.0)
            }
        }

        impl PartialOrd for $name {
            fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
                Some(self.cmp(other))
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::from_u64(0)
            }
        }

        impl From<u64> for $name {
            fn from(value: u64) -> Self {
                Self::from_u64(value)
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl FromStr for $name {
            type Err = IdError;

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::new(s)
            }
        }

        impl TryFrom<String> for $name {
            type Error = IdError;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::new(value)
            }
        }

        impl From<$name> for String {
            fn from(id: $name) -> Self {
                id.0
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let s = String::deserialize(deserializer)?;
                Self::new(s).map_err(serde::de::Error::custom)
            }
        }
    };
}

define_string_id!(
    /// Stable user-visible identifier for a Chrome profile.
    ProfileId,
    validator = validate_profile_id,
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
    prefix = "prof_"
);

define_string_id!(
    /// Unique identifier for a browser extension runtime session.
    BrowserSessionId,
    validator = |s: &str| validate_safe_token("BrowserSessionId", s),
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    prefix = "bsess_"
);

define_generation_id!(
    /// Monotonic native-host process generation (stringified `u64`).
    HostGeneration
);

define_string_id!(
    /// Unique identifier for a native-host or extension instance.
    InstanceId,
    validator = |s: &str| validate_safe_token("InstanceId", s),
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    prefix = "inst_"
);

define_string_id!(
    /// Unique identifier for a single IPC or native messaging connection.
    ConnectionId,
    validator = |s: &str| validate_safe_token("ConnectionId", s),
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    prefix = "conn_"
);

define_generation_id!(
    /// Monotonic tab lease generation (stringified `u64`).
    LeaseGeneration
);

define_generation_id!(
    /// Monotonic CDP debugger attachment generation (stringified `u64`).
    AttachmentGeneration
);

define_generation_id!(
    /// Monotonic document navigation generation (stringified `u64`).
    DocumentGeneration
);

define_string_id!(
    /// Unique identifier for an individual operation / side-effecting call.
    OperationId,
    validator = |s: &str| validate_safe_token("OperationId", s),
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    prefix = "op_"
);

define_string_id!(
    /// Unique identifier for a single-use human approval grant.
    ApprovalId,
    validator = |s: &str| validate_safe_token("ApprovalId", s),
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    prefix = "appr_"
);

define_generation_id!(
    /// Monotonic JavaScript dialog generation (stringified `u64`).
    DialogGeneration
);

define_generation_id!(
    /// Monotonic event or telemetry cursor sequence number (stringified `u64`).
    SequenceNumber
);

define_string_id!(
    /// Opaque handle representing a fenced tab control session.
    SessionHandle,
    validator = |s: &str| validate_safe_token("SessionHandle", s),
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    prefix = "sess_"
);

define_string_id!(
    /// Opaque staged file identifier passed to the extension on file uploads.
    StagingId,
    validator = |s: &str| validate_safe_token("StagingId", s),
    pattern = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    prefix = "stg_"
);

/// Snapshot-bound element reference formatted as `@e<N>` (where `N >= 1`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
pub struct ElementRef(
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = ELEMENT_REF_PATTERN)))] String,
);

impl ElementRef {
    /// Validate and construct an `ElementRef` from a string such as `"@e1"`.
    pub fn new(value: impl Into<String>) -> Result<Self, IdError> {
        let s = value.into();
        validate_element_ref(&s)?;
        Ok(Self(s))
    }

    /// Construct an `ElementRef` from a 1-based element index.
    pub fn from_index(index: u64) -> Result<Self, IdError> {
        if index == 0 {
            return Err(IdError::InvalidFormat {
                kind: "ElementRef",
                value: "@e0".to_owned(),
            });
        }
        Ok(Self(format!("@e{index}")))
    }

    /// Borrow the underlying reference string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Return the numeric 1-based index.
    pub fn index(&self) -> Result<u64, IdError> {
        validate_element_ref(&self.0)?;
        self.0[2..]
            .parse::<u64>()
            .map_err(|_| IdError::InvalidFormat {
                kind: "ElementRef",
                value: self.0.clone(),
            })
    }

    /// Consume and return the underlying string.
    #[must_use]
    pub fn into_inner(self) -> String {
        self.0
    }
}

impl Ord for ElementRef {
    fn cmp(&self, other: &Self) -> Ordering {
        cmp_canonical_decimal(&self.0[2..], &other.0[2..])
    }
}

impl PartialOrd for ElementRef {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for ElementRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for ElementRef {
    type Err = IdError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::new(s)
    }
}

impl TryFrom<String> for ElementRef {
    type Error = IdError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<ElementRef> for String {
    fn from(id: ElementRef) -> Self {
        id.0
    }
}

impl Serialize for ElementRef {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for ElementRef {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Self::new(s).map_err(serde::de::Error::custom)
    }
}

/// Validate a 64-character lowercase hexadecimal string (nonce, HMAC proof, or resume credential).
pub fn is_valid_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Serde deserializer requiring a 64-character lowercase hexadecimal string.
///
/// Never echoes the rejected input so secret credentials cannot leak into logs.
pub(crate) fn deserialize_hex64<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let s = String::deserialize(deserializer)?;
    if !is_valid_hex64(&s) {
        return Err(serde::de::Error::custom(
            "expected 64 lowercase hexadecimal characters (value redacted)",
        ));
    }
    Ok(s)
}

/// Serde deserializer requiring an optional 64-character lowercase hexadecimal string.
///
/// Never echoes the rejected input so secret credentials cannot leak into logs.
pub(crate) fn deserialize_hex64_opt<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = Option::<String>::deserialize(deserializer)?;
    if let Some(ref s) = value
        && !is_valid_hex64(s)
    {
        return Err(serde::de::Error::custom(
            "expected 64 lowercase hexadecimal characters (value redacted)",
        ));
    }
    Ok(value)
}
