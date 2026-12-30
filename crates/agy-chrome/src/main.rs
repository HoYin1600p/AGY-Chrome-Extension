//! `agy-chrome` single-binary CLI, Native Messaging host, and stdio MCP server.

use agy_install::{
    BrowserKind, DoctorOptions, InstallOptions, UninstallOptions, install_dev, run_doctor,
    uninstall_dev, validate_extension_id,
};
use agy_ipc::{candidate_runtime_dirs, discover_profiles};
use agy_mcp::{AgyIpcBackend, ClientPool, run_stdio_mcp_server};
use agy_native_host::{NativeHostConfig, run_stdio_native_host};
use clap::{Args, Parser, Subcommand};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use tracing_subscriber::EnvFilter;

const RUNTIME_DIR_ENV: &str = "AGY_CHROME_RUNTIME_DIR";
const NATIVE_HOST_ORIGIN_PREFIX: &str = "chrome-extension://";

#[derive(Debug, Parser)]
#[command(
    name = "agy-chrome",
    version,
    about = "AGY Chrome Extension native messaging host, MCP server, and installer"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run the stdio MCP server bridging Antigravity to Chrome over local IPC.
    Mcp(RuntimeDirArgs),

    /// Run the Chrome Native Messaging stdio host (auto-selected when argv[1] starts with chrome-extension://).
    NativeHost {
        /// Expected caller extension origin (for example chrome-extension://<32-char-id>/).
        #[arg(long)]
        origin: Option<String>,

        /// Override the OS-private runtime directory (defaults to AGY_CHROME_RUNTIME_DIR or platform default).
        #[arg(long)]
        runtime_dir: Option<PathBuf>,
    },

    /// Register the Native Messaging host manifest for one or more Chromium browsers.
    Install {
        /// Allowed 32-character Chrome extension ID(s).
        #[arg(long = "extension-id", required = true, value_delimiter = ',')]
        extension_ids: Vec<String>,

        /// Browser(s) to register (defaults to detected installed browsers, or Chrome).
        #[arg(long = "browser", value_delimiter = ',')]
        browsers: Vec<BrowserKind>,

        /// Custom browser --user-data-dir target.
        #[arg(long)]
        user_data_dir: Option<PathBuf>,

        /// Path to the agy-chrome binary (defaults to the current executable).
        #[arg(long)]
        binary_path: Option<PathBuf>,

        /// Override manifest output directory (useful for isolated tests).
        #[arg(long)]
        manifest_dir: Option<PathBuf>,

        /// Skip modifying Windows HKCU Registry keys.
        #[arg(long)]
        skip_registry: bool,

        /// Emit structured JSON to stdout.
        #[arg(long)]
        json: bool,
    },

    /// Remove Native Messaging host registrations idempotently.
    Uninstall {
        /// Browser(s) to unregister (defaults to all supported browsers).
        #[arg(long = "browser", value_delimiter = ',')]
        browsers: Vec<BrowserKind>,

        /// Custom browser --user-data-dir target.
        #[arg(long)]
        user_data_dir: Option<PathBuf>,

        /// Override manifest directory.
        #[arg(long)]
        manifest_dir: Option<PathBuf>,

        /// Skip modifying Windows HKCU Registry keys.
        #[arg(long)]
        skip_registry: bool,

        /// Emit structured JSON to stdout.
        #[arg(long)]
        json: bool,
    },

    /// Inspect binary health, Native Messaging manifests, runtime dirs, and live profiles.
    Doctor {
        /// Expected 32-character Chrome extension ID(s).
        #[arg(long = "extension-id", value_delimiter = ',')]
        extension_ids: Vec<String>,

        /// Browser(s) to inspect.
        #[arg(long = "browser", value_delimiter = ',')]
        browsers: Vec<BrowserKind>,

        /// Custom browser --user-data-dir target.
        #[arg(long)]
        user_data_dir: Option<PathBuf>,

        /// Path to the agy-chrome binary (defaults to the current executable).
        #[arg(long)]
        binary_path: Option<PathBuf>,

        /// Override runtime directory scanned for live profiles.
        #[arg(long)]
        runtime_dir: Option<PathBuf>,

        /// Override manifest directory.
        #[arg(long)]
        manifest_dir: Option<PathBuf>,

        /// Skip reading Windows HKCU Registry keys.
        #[arg(long)]
        skip_registry: bool,

        /// Emit structured JSON to stdout.
        #[arg(long)]
        json: bool,
    },

    /// List live connected Chrome profiles discovered via OS-private IPC.
    Profiles {
        /// Override runtime directory scanned for live profiles.
        #[arg(long)]
        runtime_dir: Option<PathBuf>,

        /// Emit structured JSON to stdout.
        #[arg(long)]
        json: bool,
    },

    /// Print version information.
    Version,
}

#[derive(Debug, Args)]
struct RuntimeDirArgs {
    /// Override runtime directory scanned for live profiles.
    #[arg(long)]
    runtime_dir: Option<PathBuf>,
}

fn init_stderr_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn"));
    let _ = tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(filter)
        .with_ansi(false)
        .try_init();
}

fn validate_extension_origin(origin: &str) -> Result<String, String> {
    let rest = origin
        .strip_prefix(NATIVE_HOST_ORIGIN_PREFIX)
        .ok_or_else(|| {
            format!(
                "invalid extension origin (must start with {NATIVE_HOST_ORIGIN_PREFIX}): {origin}"
            )
        })?;
    let id = rest
        .strip_suffix('/')
        .ok_or_else(|| format!("invalid extension origin (must end with '/'): {origin}"))?;
    validate_extension_id(id).map_err(|err| format!("invalid extension origin {origin}: {err}"))?;
    Ok(origin.to_owned())
}

fn resolve_runtime_dir(explicit: Option<PathBuf>) -> Result<Option<PathBuf>, String> {
    let candidate = if let Some(dir) = explicit {
        if dir.as_os_str().is_empty() {
            return Err("runtime directory must not be empty".to_owned());
        }
        Some(dir)
    } else if let Some(from_env) = std::env::var_os(RUNTIME_DIR_ENV) {
        if from_env.is_empty() {
            None
        } else {
            Some(PathBuf::from(from_env))
        }
    } else {
        None
    };

    if let Some(ref path) = candidate
        && !path.is_absolute()
    {
        return Err(format!(
            "runtime directory must be an absolute path: {}",
            path.display()
        ));
    }
    Ok(candidate)
}

fn default_binary_path() -> Result<PathBuf, String> {
    // nosemgrep: rust.lang.security.current-exe.current-exe
    std::env::current_exe().map_err(|err| format!("failed to resolve current executable: {err}"))
}

fn print_json<T: serde::Serialize>(value: &T) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|err| format!("failed to serialize JSON output: {err}"))?;
    println!("{text}");
    Ok(())
}

async fn run_native_host_mode(
    origin: Option<String>,
    runtime_dir: Option<PathBuf>,
) -> Result<(), String> {
    let validated_origin = match origin {
        Some(raw) => Some(validate_extension_origin(&raw)?),
        None => None,
    };
    let config = NativeHostConfig {
        extension_origin: validated_origin,
        runtime_dir_override: resolve_runtime_dir(runtime_dir)?,
        ..NativeHostConfig::default()
    };
    run_stdio_native_host(config)
        .await
        .map_err(|err| format!("native-host exited with error: {err}"))
}

async fn run_mcp_mode(runtime_dir: Option<PathBuf>) -> Result<(), String> {
    let backend = match resolve_runtime_dir(runtime_dir)? {
        Some(dir) => Arc::new(AgyIpcBackend::with_runtime_dirs(vec![dir])),
        None => Arc::new(AgyIpcBackend::new()),
    };
    let pool = Arc::new(ClientPool::new(backend));
    run_stdio_mcp_server(pool)
        .await
        .map_err(|err| format!("mcp server exited with error: {err}"))
}

async fn run_profiles_mode(runtime_dir: Option<PathBuf>, json: bool) -> Result<(), String> {
    let dirs = match resolve_runtime_dir(runtime_dir)? {
        Some(dir) => vec![dir],
        None => candidate_runtime_dirs(),
    };
    let live = discover_profiles(&dirs).await;
    let candidates: Vec<_> = live.iter().map(|p| p.descriptor.to_candidate()).collect();

    if json {
        print_json(&serde_json::json!({
            "count": candidates.len(),
            "profiles": candidates,
        }))?;
        return Ok(());
    }

    if candidates.is_empty() {
        println!("No connected Chrome profiles found.");
        return Ok(());
    }

    for entry in &candidates {
        let label = entry.profile_label.as_deref().unwrap_or("-");
        println!(
            "{}  session={}  gen={}  browser={}  ext={}  label={}  pid={}",
            entry.profile_id,
            entry.browser_session_id,
            entry.host_generation,
            entry.browser_name,
            entry.extension_version,
            label,
            entry.pid
        );
    }
    Ok(())
}

async fn dispatch() -> Result<(), String> {
    // Chrome launches Native Messaging hosts with argv[1] = "chrome-extension://<id>/"
    // and (on Windows) argv[2] = "--parent-window=<hwnd>". Dispatch before clap so
    // Chrome's positional arguments never fail CLI parsing.
    // nosemgrep: rust.lang.security.args-os.args-os
    if let Some(first_arg) = std::env::args_os().nth(1) {
        let first_str = first_arg.to_string_lossy();
        if first_str.starts_with(NATIVE_HOST_ORIGIN_PREFIX) {
            return run_native_host_mode(Some(first_str.into_owned()), None).await;
        }
    }

    let cli = Cli::parse();
    match cli.command {
        Commands::Mcp(args) => run_mcp_mode(args.runtime_dir).await,
        Commands::NativeHost {
            origin,
            runtime_dir,
        } => run_native_host_mode(origin, runtime_dir).await,
        Commands::Install {
            extension_ids,
            browsers,
            user_data_dir,
            binary_path,
            manifest_dir,
            skip_registry,
            json,
        } => {
            let bin = match binary_path {
                Some(p) => p,
                None => default_binary_path()?,
            };
            let report = install_dev(&InstallOptions {
                binary_path: bin,
                extension_ids,
                browsers,
                user_data_dir,
                manifest_dir_override: manifest_dir,
                skip_registry,
            })
            .map_err(|err| format!("install failed: {err}"))?;

            if json {
                print_json(&report)?;
            } else {
                println!(
                    "Installed {} for {} origin(s):",
                    report.host_name,
                    report.allowed_origins.len()
                );
                for reg in &report.registrations {
                    println!(
                        "  - {}: {}",
                        reg.browser.display_name(),
                        reg.manifest_path.display()
                    );
                }
            }
            Ok(())
        }
        Commands::Uninstall {
            browsers,
            user_data_dir,
            manifest_dir,
            skip_registry,
            json,
        } => {
            let report = uninstall_dev(&UninstallOptions {
                browsers,
                user_data_dir,
                manifest_dir_override: manifest_dir,
                skip_registry,
            })
            .map_err(|err| format!("uninstall failed: {err}"))?;

            if json {
                print_json(&report)?;
            } else {
                println!(
                    "Removed {} manifest(s) and {} registry key(s).",
                    report.removed_manifests.len(),
                    report.removed_registry_keys.len()
                );
            }
            Ok(())
        }
        Commands::Doctor {
            extension_ids,
            browsers,
            user_data_dir,
            binary_path,
            runtime_dir,
            manifest_dir,
            skip_registry,
            json,
        } => {
            let bin = match binary_path {
                Some(p) => Some(p),
                None => Some(default_binary_path()?),
            };
            let runtime_dirs_override = resolve_runtime_dir(runtime_dir)?.map(|d| vec![d]);
            let report = run_doctor(&DoctorOptions {
                binary_path: bin,
                expected_extension_ids: extension_ids,
                browsers,
                user_data_dir,
                runtime_dirs_override,
                manifest_dir_override: manifest_dir,
                skip_registry,
            })
            .await;

            if json {
                print_json(&report)?;
            } else {
                println!("Doctor status: {}", if report.ok { "OK" } else { "ISSUES" });
                println!(
                    "Binary: {} (exists={}, executable={})",
                    report
                        .binary
                        .path
                        .as_ref()
                        .map(|p| p.display().to_string())
                        .unwrap_or_else(|| "<none>".to_owned()),
                    report.binary.exists,
                    report.binary.executable
                );
                println!("NMH registrations: {}", report.nmh_registrations.len());
                for reg in &report.nmh_registrations {
                    let status = if reg.issues.is_empty() {
                        "OK".to_owned()
                    } else {
                        reg.issues.join("; ")
                    };
                    println!(
                        "  - {}: {} ({})",
                        reg.browser.display_name(),
                        reg.manifest_path.display(),
                        status
                    );
                }
                println!("Live profiles: {}", report.live_profiles.count);
                for warning in &report.warnings {
                    println!("Warning: {warning}");
                }
            }
            Ok(())
        }
        Commands::Profiles { runtime_dir, json } => run_profiles_mode(runtime_dir, json).await,
        Commands::Version => {
            println!("agy-chrome {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    init_stderr_tracing();
    match dispatch().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
