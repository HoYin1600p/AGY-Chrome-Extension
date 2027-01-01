//! Top-level Native Messaging host lifecycle wiring `nmh_io`, `agy_ipc`, `staging`, and `broker`.

use crate::broker::{
    BrokerIngress, RegisteredClient, create_broker_ingress, current_time_ms,
    perform_nmh_startup_handshake, run_broker_loop_with_staging,
};
use crate::config::{DEFAULT_BROWSER_NAME, NativeHostConfig, next_persisted_host_generation};
use crate::error::NativeHostError;
use crate::nmh_io::{spawn_nmh_reader, spawn_nmh_writer};
use crate::staging::{StagingRootGuard, StagingStore, sweep_stale_staging_dirs};
use agy_ipc::{
    InstanceDescriptor, IpcListener, IpcStream, ServerIdentity, generate_instance_hex16,
    generate_secret_hex64, perform_server_handshake_fallible, primary_runtime_dir,
    remove_descriptor_guarded, write_descriptor_atomic,
};
use agy_protocol::{
    BrowserSessionId, ConnectionId, HostGeneration, InstanceId, PROTOCOL_VERSION_MAX,
    PROTOCOL_VERSION_MIN, ProfileId,
};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

/// Maximum time an unauthenticated IPC peer has to complete the mutual HMAC handshake.
const IPC_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);

/// Metadata published once the host has completed the NMH handshake, bound IPC,
/// and atomically written its `InstanceDescriptor`.
#[derive(Debug, Clone)]
pub struct BrokerReady {
    pub instance_id: InstanceId,
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub host_generation: HostGeneration,
    pub ipc_address: String,
    pub descriptor_path: PathBuf,
    pub runtime_dir: PathBuf,
    pub staging_root: PathBuf,
    pub shutdown: CancellationToken,
}

/// Shared descriptor state serializing `remove_now` and `ProfileUpdated` label rewrites.
pub struct DescriptorState {
    runtime_dir: PathBuf,
    descriptor: InstanceDescriptor,
    removed: bool,
}

/// RAII guard ensuring the descriptor file is removed on normal drain, error, or panic,
/// and preventing racing `profile_label` rewrites from recreating a removed descriptor.
pub struct DescriptorGuard {
    state: Arc<Mutex<DescriptorState>>,
}

impl DescriptorGuard {
    fn new(runtime_dir: PathBuf, descriptor: InstanceDescriptor) -> Self {
        Self {
            state: Arc::new(Mutex::new(DescriptorState {
                runtime_dir,
                descriptor,
                removed: false,
            })),
        }
    }

    fn remove_now(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.removed {
            return;
        }
        guard.removed = true;
        if let Err(err) =
            remove_descriptor_guarded(&guard.runtime_dir, &guard.descriptor.instance_id)
        {
            warn!(
                dir = %guard.runtime_dir.display(),
                instance_id = %guard.descriptor.instance_id,
                error = %err,
                "failed guarded descriptor removal"
            );
        }
    }

    fn update_profile_label(&self, profile_label: Option<String>) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.removed {
            return;
        }
        if guard.descriptor.profile_label == profile_label {
            return;
        }
        guard.descriptor.profile_label = profile_label;
        if let Err(err) = write_descriptor_atomic(&guard.runtime_dir, &guard.descriptor) {
            warn!(
                dir = %guard.runtime_dir.display(),
                instance_id = %guard.descriptor.instance_id,
                error = %err,
                "failed atomic descriptor rewrite for profileLabel update"
            );
        }
    }
}

impl Drop for DescriptorGuard {
    fn drop(&mut self) {
        self.remove_now();
    }
}

/// Run the Chrome Native Messaging host over process `stdin` and `stdout`.
pub async fn run_stdio_native_host(config: NativeHostConfig) -> Result<(), NativeHostError> {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    run_native_host_with_io(stdin, stdout, config).await
}

/// Run the Native Messaging host over arbitrary blocking `reader`/`writer` streams.
pub async fn run_native_host_with_io<R, W>(
    reader: R,
    writer: W,
    config: NativeHostConfig,
) -> Result<(), NativeHostError>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    run_native_host_with_io_and_ready(reader, writer, config, None).await
}

/// Same as [`run_native_host_with_io`], optionally notifying `ready_tx` once the
/// IPC listener is bound and the instance descriptor has been atomically written.
pub async fn run_native_host_with_io_and_ready<R, W>(
    reader: R,
    writer: W,
    config: NativeHostConfig,
    ready_tx: Option<oneshot::Sender<BrokerReady>>,
) -> Result<(), NativeHostError>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    let (mut nmh_rx, reader_ctrl, _reader_thread) = spawn_nmh_reader(reader);
    let (nmh_writer, _writer_thread) = spawn_nmh_writer(writer);

    // Resolve runtime directory and monotonic persisted hostGeneration (fail closed).
    let runtime_dir = match &config.runtime_dir_override {
        Some(dir) => dir.clone(),
        None => match primary_runtime_dir() {
            Ok(dir) => dir,
            Err(err) => {
                nmh_writer.close();
                return Err(err.into());
            }
        },
    };
    let effective_host_generation = match &config.host_generation_override {
        Some(explicit) => explicit.clone(),
        None => match next_persisted_host_generation(&runtime_dir, &config.host_generation) {
            Ok(next_gen) => next_gen,
            Err(err) => {
                nmh_writer.close();
                return Err(err);
            }
        },
    };

    // 1. Create private `<runtime_dir>/staging/<instance_hex16>/` + `.owner.json`
    //    and safely sweep abandoned sibling directories BEFORE NMH startup handshake.
    let instance_hex16 = generate_instance_hex16();
    let started_at_ms = current_time_ms();
    let mut staging_guard = match StagingRootGuard::create(
        &runtime_dir,
        &instance_hex16,
        &config.instance_id,
        started_at_ms,
    ) {
        Ok(guard) => guard,
        Err(err) => {
            nmh_writer.close();
            return Err(err.into());
        }
    };
    let swept = sweep_stale_staging_dirs(&runtime_dir, started_at_ms, Some(&config.instance_id));
    if swept > 0 {
        info!(swept, "swept stale upload staging directories on startup");
    }

    // 2. Complete extension `hello` -> `hello_ack` BEFORE binding IPC or publishing descriptor.
    //    Advertise `staging_root` EXCLUSIVELY on NMH `hello_ack`.
    let ext_identity = match perform_nmh_startup_handshake(
        &mut nmh_rx,
        &nmh_writer,
        &reader_ctrl,
        &config,
        &effective_host_generation,
        Some(staging_guard.advertising_path()),
    )
    .await
    {
        Ok(id) => id,
        Err(err) => {
            nmh_writer.close();
            return Err(err);
        }
    };

    info!(
        profile_id = %ext_identity.profile_id,
        browser_session_id = %ext_identity.browser_session_id,
        instance_id = %config.instance_id,
        host_generation = %effective_host_generation,
        origin = config.extension_origin.as_deref().unwrap_or(""),
        "completed NMH startup handshake"
    );

    // 3. Bind OS-private IPC listener.
    let (listener, ipc_address) = match IpcListener::bind_in_dir(&runtime_dir, &instance_hex16) {
        Ok(pair) => pair,
        Err(err) => {
            nmh_writer.close();
            return Err(err.into());
        }
    };

    // 4. Atomically write instance descriptor after listener is ready to accept.
    let auth_secret = generate_secret_hex64();
    let descriptor = InstanceDescriptor {
        instance_id: config.instance_id.clone(),
        profile_id: ext_identity.profile_id.clone(),
        browser_session_id: ext_identity.browser_session_id.clone(),
        host_generation: effective_host_generation.clone(),
        profile_label: None,
        browser_name: DEFAULT_BROWSER_NAME.to_owned(),
        extension_version: ext_identity.extension_version.clone(),
        pid: std::process::id(),
        ipc_address: ipc_address.clone(),
        auth_secret: auth_secret.clone(),
        protocol_min: PROTOCOL_VERSION_MIN,
        protocol_max: PROTOCOL_VERSION_MAX,
        started_at_ms,
    };
    let descriptor_path = match write_descriptor_atomic(&runtime_dir, &descriptor) {
        Ok(path) => path,
        Err(err) => {
            nmh_writer.close();
            return Err(err.into());
        }
    };
    let descriptor_guard = Arc::new(DescriptorGuard::new(runtime_dir.clone(), descriptor));

    // 5. Spawn IPC accept loop and handshake workers.
    //    Keep `ServerIdentity.staging_root = None` on IPC `hello_ack`.
    let channels = create_broker_ingress::<IpcStream>(config.resume_timeout_ms);
    let shutdown = channels.shutdown.clone();
    let server_identity = Arc::new(ServerIdentity {
        profile_id: ext_identity.profile_id.clone(),
        browser_session_id: ext_identity.browser_session_id.clone(),
        host_generation: effective_host_generation.clone(),
        instance_id: config.instance_id.clone(),
        staging_root: None,
        capabilities: vec!["broker.v1".to_owned(), "resume.v1".to_owned()],
    });

    let staging_root_path = staging_guard.root_dir().to_path_buf();
    if let Some(tx) = ready_tx {
        let _ = tx.send(BrokerReady {
            instance_id: config.instance_id.clone(),
            profile_id: ext_identity.profile_id.clone(),
            browser_session_id: ext_identity.browser_session_id.clone(),
            host_generation: effective_host_generation.clone(),
            ipc_address,
            descriptor_path,
            runtime_dir,
            staging_root: staging_root_path.clone(),
            shutdown: shutdown.clone(),
        });
    }

    let accept_ingress = channels.ingress.clone();
    let accept_shutdown = shutdown.clone();
    let mut accept_task = tokio::spawn(run_ipc_accept_loop(
        listener,
        auth_secret,
        server_identity,
        accept_ingress,
        accept_shutdown,
    ));

    // 6. Run main broker loop until stdin EOF / fatal error / shutdown.
    //    `run_broker_loop_with_staging` cancels all active staging workers and waits
    //    unconditionally until every blocking staging worker has exited before returning,
    //    so `staging_guard.cleanup_now()` below never unlinks `<stagingRoot>` under a live worker.
    let staging_store = Arc::new(Mutex::new(StagingStore::new(staging_root_path)));
    let guard_for_drain = Arc::clone(&descriptor_guard);
    let guard_for_label = Arc::clone(&descriptor_guard);
    let reason = run_broker_loop_with_staging(
        &config,
        &effective_host_generation,
        &ext_identity.profile_id,
        nmh_rx,
        nmh_writer,
        channels,
        Some(staging_store),
        move || {
            guard_for_drain.remove_now();
        },
        move |profile_label| {
            guard_for_label.update_profile_label(profile_label);
        },
    )
    .await;

    info!(reason = %reason, "native host broker exited cleanly");
    shutdown.cancel();

    // Await accept_task cleanly so Unix listener Drop unlinks the socket file.
    let accept_wait = Duration::from_millis(config.shutdown_budget_ms.min(500));
    if tokio::time::timeout(accept_wait, &mut accept_task)
        .await
        .is_err()
    {
        accept_task.abort();
    }

    descriptor_guard.remove_now();
    staging_guard.cleanup_now();

    Ok(())
}

async fn run_ipc_accept_loop(
    mut listener: IpcListener,
    auth_secret: String,
    identity: Arc<ServerIdentity>,
    ingress: BrokerIngress<IpcStream>,
    shutdown: CancellationToken,
) {
    loop {
        let accept_res = tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            res = listener.accept() => res,
        };
        let mut stream = match accept_res {
            Ok(s) => s,
            Err(err) => {
                if shutdown.is_cancelled() {
                    break;
                }
                warn!(error = %err, "IPC accept error");
                tokio::time::sleep(Duration::from_millis(25)).await;
                continue;
            }
        };

        let hs_secret = auth_secret.clone();
        let hs_identity = Arc::clone(&identity);
        let hs_ingress = ingress.clone();
        let hs_shutdown = shutdown.clone();
        tokio::spawn(async move {
            let resumed_owner: Arc<Mutex<Option<(ConnectionId, String)>>> =
                Arc::new(Mutex::new(None));
            let resumed_owner_cb = Arc::clone(&resumed_owner);
            let hs_fut = perform_server_handshake_fallible(
                &mut stream,
                &hs_secret,
                &hs_identity,
                |conn_id, client_session_id, claims| {
                    let resume_ingress = hs_ingress.clone();
                    let owner_slot = Arc::clone(&resumed_owner_cb);
                    async move {
                        // Record owner BEFORE calling relay_resume so any timeout,
                        // cancel, or drop during/after relay emits client_disconnected.
                        *owner_slot.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((conn_id.clone(), client_session_id.clone()));
                        resume_ingress
                            .relay_resume(conn_id, client_session_id, claims)
                            .await
                    }
                },
            );
            let res = tokio::select! {
                biased;
                _ = hs_shutdown.cancelled() => {
                    emit_aborted_if_resumed(&resumed_owner, &hs_ingress, "host shutting down during handshake");
                    return;
                }
                r = tokio::time::timeout(IPC_HANDSHAKE_TIMEOUT, hs_fut) => r,
            };
            match res {
                Ok(Ok(handshake)) => {
                    if hs_shutdown.is_cancelled() {
                        emit_aborted_if_resumed(
                            &resumed_owner,
                            &hs_ingress,
                            "host shutting down after handshake",
                        );
                        return;
                    }
                    let reg = RegisteredClient {
                        connection_id: handshake.connection_id,
                        client_session_id: handshake.client_session_id,
                        stream,
                    };
                    if let Err(err) = hs_ingress.register_client(reg).await {
                        debug!(error = %err, "dropped authenticated client during shutdown");
                        emit_aborted_if_resumed(
                            &resumed_owner,
                            &hs_ingress,
                            "failed to register authenticated client",
                        );
                    }
                }
                Ok(Err(err)) => {
                    debug!(error = %err, "IPC client handshake failed");
                    emit_aborted_if_resumed(
                        &resumed_owner,
                        &hs_ingress,
                        &format!("handshake failed after resume: {err}"),
                    );
                }
                Err(_elapsed) => {
                    debug!("IPC client handshake timed out");
                    emit_aborted_if_resumed(
                        &resumed_owner,
                        &hs_ingress,
                        "handshake timed out after resume",
                    );
                }
            }
        });
    }
}

fn emit_aborted_if_resumed(
    resumed_owner: &Mutex<Option<(ConnectionId, String)>>,
    ingress: &BrokerIngress<IpcStream>,
    reason: &str,
) {
    if let Some((conn_id, client_session_id)) = resumed_owner
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    {
        ingress.notify_handshake_aborted(conn_id, client_session_id, reason.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agy_ipc::ensure_private_dir;
    use uuid::Uuid;

    #[cfg(not(unix))]
    fn test_temp_dir() -> PathBuf {
        std::env::var_os("CARGO_TARGET_TMPDIR")
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var_os("TEMP").filter(|v| !v.is_empty()))
            .or_else(|| std::env::var_os("TMP").filter(|v| !v.is_empty()))
            .or_else(|| std::env::var_os("TMPDIR").filter(|v| !v.is_empty()))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/tmp"))
    }

    #[test]
    fn descriptor_guard_prevents_label_rewrite_after_remove() {
        let short = &Uuid::new_v4().simple().to_string()[..8];
        #[cfg(unix)]
        let dir = PathBuf::from(format!("/tmp/agy-dg-{short}"));
        #[cfg(not(unix))]
        let dir = test_temp_dir().join(format!("agy-dg-{short}"));
        ensure_private_dir(&dir).unwrap();

        let id = InstanceId::generate();
        let desc = InstanceDescriptor {
            instance_id: id.clone(),
            profile_id: ProfileId::new("prof_dg").unwrap(),
            browser_session_id: BrowserSessionId::new("bsess_dg").unwrap(),
            host_generation: HostGeneration::from_u64(1),
            profile_label: None,
            browser_name: "Chrome".to_owned(),
            extension_version: "0.1.0".to_owned(),
            pid: std::process::id(),
            ipc_address: "dummy-dg".to_owned(),
            auth_secret: "aa".repeat(32),
            protocol_min: PROTOCOL_VERSION_MIN,
            protocol_max: PROTOCOL_VERSION_MAX,
            started_at_ms: current_time_ms(),
        };
        let path = write_descriptor_atomic(&dir, &desc).unwrap();
        let guard = DescriptorGuard::new(dir.clone(), desc);

        // Before removal, label update rewrites atomically.
        guard.update_profile_label(Some("Personal".to_owned()));
        let parsed: InstanceDescriptor =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed.profile_label.as_deref(), Some("Personal"));

        // After removal, label update MUST be a no-op and never recreate the file.
        guard.remove_now();
        assert!(!path.exists());
        guard.update_profile_label(Some("ShouldNotRecreate".to_owned()));
        assert!(
            !path.exists(),
            "label rewrite must never recreate removed descriptor"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
