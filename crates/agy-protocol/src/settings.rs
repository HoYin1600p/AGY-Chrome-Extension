//! User-configurable extension settings and domain policy types.

use serde::{Deserialize, Deserializer, Serialize};

/// Minimum valid `screenshot_max_dimension` in pixels.
pub const MIN_SCREENSHOT_MAX_DIMENSION: u32 = 1;

/// Maximum valid `screenshot_max_dimension` in pixels.
pub const MAX_SCREENSHOT_MAX_DIMENSION: u32 = 16_384;

fn deserialize_screenshot_max_dimension<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<u32, D::Error> {
    let value = u32::deserialize(deserializer)?;
    if !(MIN_SCREENSHOT_MAX_DIMENSION..=MAX_SCREENSHOT_MAX_DIMENSION).contains(&value) {
        return Err(serde::de::Error::custom(format!(
            "screenshotMaxDimension must be in {MIN_SCREENSHOT_MAX_DIMENSION}..={MAX_SCREENSHOT_MAX_DIMENSION}, got {value}"
        )));
    }
    Ok(value)
}

/// Image format used for browser screenshots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ScreenshotFormat {
    #[default]
    Jpeg,
    Webp,
    Png,
}

/// Autonomy level governing when human approval is required.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AutonomyMode {
    Autonomous,
    #[default]
    ConfirmSensitive,
    Strict,
}

/// Origin/domain allow and block lists enforced by the policy engine.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainRules {
    pub allow: Vec<String>,
    pub block: Vec<String>,
}

/// Persistent extension settings synchronized with the native host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_label: Option<String>,
    pub autonomy_mode: AutonomyMode,
    pub onboarding_completed: bool,
    pub domain_rules: DomainRules,
    pub show_takeover_hud: bool,
    pub show_cursor_feedback: bool,
    pub screenshot_default_format: ScreenshotFormat,
    #[serde(deserialize_with = "deserialize_screenshot_max_dimension")]
    #[cfg_attr(feature = "schema-gen", schemars(range(min = 1, max = 16384)))]
    pub screenshot_max_dimension: u32,
    pub upload_allowed_roots: Vec<String>,
    pub capture_response_bodies: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            profile_label: None,
            autonomy_mode: AutonomyMode::ConfirmSensitive,
            onboarding_completed: false,
            domain_rules: DomainRules::default(),
            show_takeover_hud: true,
            show_cursor_feedback: true,
            screenshot_default_format: ScreenshotFormat::Jpeg,
            screenshot_max_dimension: 1280,
            upload_allowed_roots: Vec::new(),
            capture_response_bodies: false,
        }
    }
}
