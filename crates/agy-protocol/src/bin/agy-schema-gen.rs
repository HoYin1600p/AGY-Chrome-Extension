//! Deterministic Draft 2020-12 JSON Schema generator for `agy-protocol`.

use agy_protocol::limits::{
    DEFAULT_COMMAND_DEADLINE_MS, DEFAULT_MAX_CONCURRENT_SCREENSHOTS,
    DEFAULT_MCP_OUTPUT_BUDGET_BYTES, MAX_EXT_TO_NATIVE_BYTES, MAX_GLOBAL_QUEUED_BYTES,
    MAX_IPC_FRAME_BYTES, MAX_NATIVE_TO_EXT_BYTES, MAX_QUEUED_BYTES_PER_CLIENT,
    MAX_UPLOAD_FILES_PER_REQUEST, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN,
};
use agy_protocol::{
    ApprovalPendingDetails, CommandRequest, CommandResponse, Envelope, MAX_SAFE_INT,
    MAX_TAB_METADATA_LEN, Settings,
};
use schemars::JsonSchema;
use schemars::generate::SchemaSettings;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const JS_MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
const JS_MIN_SAFE_INT: i64 = -9_007_199_254_740_991;

struct Config {
    out_dir: PathBuf,
    check: bool,
}

fn parse_args() -> Result<Config, String> {
    let mut out_dir = PathBuf::from("protocol/schema");
    let mut check = false;
    // nosemgrep: rust.lang.security.args.args
    let mut args = env::args().skip(1);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--out-dir" => {
                let Some(value) = args.next() else {
                    return Err("--out-dir requires a directory path".to_owned());
                };
                out_dir = PathBuf::from(value);
            }
            "--check" => {
                check = true;
            }
            "--help" | "-h" => {
                println!("Usage: agy-schema-gen [--out-dir <dir>] [--check]");
                std::process::exit(0);
            }
            other => {
                return Err(format!("unknown argument: {other}"));
            }
        }
    }

    Ok(Config { out_dir, check })
}

fn sort_value(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let sorted: BTreeMap<String, Value> =
                map.into_iter().map(|(k, v)| (k, sort_value(v))).collect();
            let mut out = Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sort_value).collect()),
        other => other,
    }
}

fn merge_min(map: &mut Map<String, Value>, default_min: i64) {
    let merged = match map.get("minimum").and_then(Value::as_i64) {
        Some(existing) => existing.max(default_min),
        None => default_min,
    };
    map.insert("minimum".to_owned(), Value::from(merged));
}

fn merge_max(map: &mut Map<String, Value>, default_max: i64) {
    let merged = match map.get("maximum").and_then(Value::as_i64) {
        Some(existing) => existing.min(default_max),
        None => default_max,
    };
    map.insert("maximum".to_owned(), Value::from(merged));
}

/// Recursively replace `schemars` numeric `format` keys with explicit Draft 2020-12 bounds
/// so Ajv validates integer ranges natively without a runtime `ajv-formats` dependency.
fn normalize_numeric_formats(value: &mut Value) {
    match value {
        Value::Object(map) => {
            if let Some(fmt) = map.get("format").and_then(Value::as_str).map(str::to_owned) {
                match fmt.as_str() {
                    "uint8" => {
                        map.remove("format");
                        merge_min(map, 0);
                        merge_max(map, i64::from(u8::MAX));
                    }
                    "uint16" => {
                        map.remove("format");
                        merge_min(map, 0);
                        merge_max(map, i64::from(u16::MAX));
                    }
                    "uint32" => {
                        map.remove("format");
                        merge_min(map, 0);
                        merge_max(map, i64::from(u32::MAX));
                    }
                    "uint64" => {
                        map.remove("format");
                        merge_min(map, 0);
                        merge_max(map, JS_MAX_SAFE_INT);
                    }
                    "int32" => {
                        map.remove("format");
                        merge_min(map, i64::from(i32::MIN));
                        merge_max(map, i64::from(i32::MAX));
                    }
                    "int64" => {
                        map.remove("format");
                        merge_min(map, JS_MIN_SAFE_INT);
                        merge_max(map, JS_MAX_SAFE_INT);
                    }
                    "float" | "double" => {
                        map.remove("format");
                    }
                    _ => {}
                }
            }
            for child in map.values_mut() {
                normalize_numeric_formats(child);
            }
        }
        Value::Array(items) => {
            for child in items {
                normalize_numeric_formats(child);
            }
        }
        _ => {}
    }
}

/// Pin every top-level envelope variant's `v` property to `const: 1` (minimum/maximum 1).
fn pin_envelope_version(value: &mut Value) {
    if let Some(variants) = value.get_mut("oneOf").and_then(Value::as_array_mut) {
        for variant in variants {
            if let Some(props) = variant.get_mut("properties").and_then(Value::as_object_mut)
                && props.contains_key("v")
            {
                let mut v_schema = Map::new();
                v_schema.insert("const".to_owned(), Value::from(PROTOCOL_VERSION_MIN));
                v_schema.insert("maximum".to_owned(), Value::from(PROTOCOL_VERSION_MAX));
                v_schema.insert("minimum".to_owned(), Value::from(PROTOCOL_VERSION_MIN));
                v_schema.insert("type".to_owned(), Value::String("integer".to_owned()));
                props.insert("v".to_owned(), Value::Object(v_schema));
            }
        }
    }
}

/// Inject `ApprovalPendingDetails` and conditional `allOf` constraint on `ProtocolError`
/// so `APPROVAL_PENDING` always requires typed `details` in JSON Schema / Ajv.
fn inject_approval_pending_constraint(value: &mut Value) {
    let has_protocol_error = value
        .get("$defs")
        .and_then(|d| d.get("ProtocolError"))
        .is_some();
    if !has_protocol_error {
        return;
    }

    let details_gen = SchemaSettings::draft2020_12()
        .for_deserialize()
        .into_generator();
    let details_schema = details_gen.into_root_schema_for::<ApprovalPendingDetails>();
    let mut details_val =
        serde_json::to_value(details_schema).expect("serialize ApprovalPendingDetails schema");
    if let Some(obj) = details_val.as_object_mut() {
        obj.remove("$schema");
        obj.remove("$defs");
        obj.remove("title");
    }
    normalize_numeric_formats(&mut details_val);

    if let Some(defs) = value.get_mut("$defs").and_then(Value::as_object_mut) {
        defs.insert("ApprovalPendingDetails".to_owned(), details_val);
        if let Some(pe) = defs.get_mut("ProtocolError").and_then(Value::as_object_mut) {
            let conditional = serde_json::json!({
                "if": {
                    "properties": {
                        "code": { "const": "APPROVAL_PENDING" }
                    },
                    "required": ["code"]
                },
                "then": {
                    "properties": {
                        "details": { "$ref": "#/$defs/ApprovalPendingDetails" }
                    },
                    "required": ["details"]
                }
            });
            pe.insert("allOf".to_owned(), Value::Array(vec![conditional]));
        }
    }
}

fn render_schema<T: JsonSchema>(
    settings: SchemaSettings,
    id: &str,
    is_envelope: bool,
) -> Result<Vec<u8>, String> {
    let generator = settings.into_generator();
    let schema = generator.into_root_schema_for::<T>();
    let mut value = serde_json::to_value(&schema)
        .map_err(|err| format!("failed to serialize schema {id}: {err}"))?;
    normalize_numeric_formats(&mut value);
    inject_approval_pending_constraint(&mut value);
    if is_envelope {
        pin_envelope_version(&mut value);
    }
    if let Value::Object(ref mut obj) = value {
        obj.insert("$id".to_owned(), Value::String(id.to_owned()));
    }
    let sorted = sort_value(value);
    let mut json = serde_json::to_string_pretty(&sorted)
        .map_err(|err| format!("failed to format schema {id}: {err}"))?;
    json.push('\n');
    Ok(json.into_bytes())
}

fn render_limits() -> Result<Vec<u8>, String> {
    let raw = serde_json::json!({
        "DEFAULT_COMMAND_DEADLINE_MS": DEFAULT_COMMAND_DEADLINE_MS,
        "DEFAULT_MAX_CONCURRENT_SCREENSHOTS": DEFAULT_MAX_CONCURRENT_SCREENSHOTS,
        "DEFAULT_MCP_OUTPUT_BUDGET_BYTES": DEFAULT_MCP_OUTPUT_BUDGET_BYTES,
        "MAX_EXT_TO_NATIVE_BYTES": MAX_EXT_TO_NATIVE_BYTES,
        "MAX_GLOBAL_QUEUED_BYTES": MAX_GLOBAL_QUEUED_BYTES,
        "MAX_IPC_FRAME_BYTES": MAX_IPC_FRAME_BYTES,
        "MAX_NATIVE_TO_EXT_BYTES": MAX_NATIVE_TO_EXT_BYTES,
        "MAX_QUEUED_BYTES_PER_CLIENT": MAX_QUEUED_BYTES_PER_CLIENT,
        "MAX_SAFE_INT": MAX_SAFE_INT,
        "MAX_TAB_METADATA_LEN": MAX_TAB_METADATA_LEN,
        "MAX_UPLOAD_FILES_PER_REQUEST": MAX_UPLOAD_FILES_PER_REQUEST,
        "PROTOCOL_VERSION_MAX": PROTOCOL_VERSION_MAX,
        "PROTOCOL_VERSION_MIN": PROTOCOL_VERSION_MIN,
    });
    let sorted = sort_value(raw);
    let mut json = serde_json::to_string_pretty(&sorted)
        .map_err(|err| format!("failed to format limits.json: {err}"))?;
    json.push('\n');
    Ok(json.into_bytes())
}

fn generate_all() -> Result<Vec<(&'static str, Vec<u8>)>, String> {
    Ok(vec![
        (
            "envelope.input.schema.json",
            render_schema::<Envelope>(
                SchemaSettings::draft2020_12().for_deserialize(),
                "urn:agy-chrome:schema:envelope.input.v1",
                true,
            )?,
        ),
        (
            "envelope.output.schema.json",
            render_schema::<Envelope>(
                SchemaSettings::draft2020_12().for_serialize(),
                "urn:agy-chrome:schema:envelope.output.v1",
                true,
            )?,
        ),
        (
            "commands.input.schema.json",
            render_schema::<CommandRequest>(
                SchemaSettings::draft2020_12().for_deserialize(),
                "urn:agy-chrome:schema:commands.input.v1",
                false,
            )?,
        ),
        (
            "commands.output.schema.json",
            render_schema::<CommandResponse>(
                SchemaSettings::draft2020_12().for_serialize(),
                "urn:agy-chrome:schema:commands.output.v1",
                false,
            )?,
        ),
        (
            "settings.schema.json",
            render_schema::<Settings>(
                SchemaSettings::draft2020_12().for_deserialize(),
                "urn:agy-chrome:schema:settings.v1",
                false,
            )?,
        ),
        (
            "approval.schema.json",
            render_schema::<ApprovalPendingDetails>(
                SchemaSettings::draft2020_12().for_deserialize(),
                "urn:agy-chrome:schema:approval.v1",
                false,
            )?,
        ),
        ("limits.json", render_limits()?),
    ])
}

fn normalize_crlf(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            out.push(b'\n');
            i += 2;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

fn write_or_check(out_dir: &Path, check: bool, files: &[(&str, Vec<u8>)]) -> Result<(), String> {
    if !check {
        fs::create_dir_all(out_dir)
            .map_err(|err| format!("failed to create {}: {err}", out_dir.display()))?;
    }

    let mut drift = Vec::new();
    for (name, bytes) in files {
        let path = out_dir.join(name);
        if check {
            match fs::read(&path) {
                Ok(existing) if normalize_crlf(&existing) == *bytes => {}
                Ok(_) => drift.push(format!("modified: {}", path.display())),
                Err(err) => drift.push(format!("missing/unreadable ({err}): {}", path.display())),
            }
        } else {
            fs::write(&path, bytes)
                .map_err(|err| format!("failed to write {}: {err}", path.display()))?;
            println!("wrote {}", path.display());
        }
    }

    if !drift.is_empty() {
        return Err(format!(
            "schema drift detected:\n{}",
            drift
                .into_iter()
                .map(|line| format!("  - {line}"))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }

    Ok(())
}

fn main() -> ExitCode {
    let config = match parse_args() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    let files = match generate_all() {
        Ok(files) => files,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    if let Err(err) = write_or_check(&config.out_dir, config.check, &files) {
        eprintln!("error: {err}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
