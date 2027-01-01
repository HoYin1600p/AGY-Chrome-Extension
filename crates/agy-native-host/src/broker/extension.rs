//! Inbound Native Messaging extension frame validation and routing.

use super::client::{PendingDisconnectQueue, handle_client_disconnect, send_mandatory_to_client};
use super::staging_coord::{
    MAX_PENDING_SYNC_PONGS, ProfileCanonicalizationDone, StagingBrokerState,
};
use super::{current_time_ms, now_safe_u64, parse_profile_sync_ping_seq};
use crate::client_conn::ClientHandle;
use crate::correlation::{CorrelationTable, ResolvedResponse};
use crate::nmh_io::NmhWriter;
use crate::staging::SharedStagingStore;
use agy_protocol::{
    BridgeEvent, CommandName, CommandResponse, ConnectionId, Envelope, ErrorCode, EventEnvelope,
    Outcome, PROTOCOL_VERSION_MAX, PingEnvelope, PongEnvelope, ProfileId, ProtocolError,
    ResponseBody, ResponseEnvelope, SessionClosedEnvelope, TransportDirection,
};
use std::collections::HashMap;
use std::sync::Arc;
use tracing::{debug, warn};

#[allow(clippy::too_many_arguments)]
pub(super) fn handle_extension_frame<L>(
    envelope: Envelope,
    expected_profile_id: &ProfileId,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    on_profile_label: &mut L,
    pending_disconnects: &mut PendingDisconnectQueue,
) where
    L: FnMut(Option<String>),
{
    if let Err(err) = envelope.validate_for_transport(TransportDirection::NmhExtToHost) {
        handle_invalid_extension_frame(
            envelope,
            err,
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
        return;
    }

    match envelope {
        Envelope::Response(resp) => {
            handle_extension_response(
                resp,
                nmh_writer,
                correlation,
                clients,
                staging,
                pending_disconnects,
            );
        }
        Envelope::ResumeSessionsResponse(res) => {
            let delivered = correlation.resolve_resume(&res.id, &res.connection_id, res.resumed);
            if !delivered {
                debug!(
                    id = %res.id,
                    connection_id = %res.connection_id,
                    "discarding late or mismatched resume_sessions_response"
                );
            }
        }
        Envelope::Event(ev) => {
            handle_extension_event(
                ev,
                expected_profile_id,
                nmh_writer,
                correlation,
                clients,
                staging,
                on_profile_label,
                pending_disconnects,
            );
        }
        Envelope::SessionClosed(closed) => {
            handle_extension_session_closed(
                closed,
                nmh_writer,
                correlation,
                clients,
                staging,
                pending_disconnects,
            );
        }
        Envelope::Ping(ping) => {
            handle_extension_ping(ping, nmh_writer, staging);
        }
        Envelope::Pong(_) => {
            debug!("received pong from extension");
        }
        Envelope::Hello(_) => {
            warn!("ignoring unexpected duplicate hello from extension");
        }
        other => {
            warn!(
                kind = other.kind(),
                "unexpected extension envelope after validation"
            );
        }
    }
}

fn handle_invalid_extension_frame(
    envelope: Envelope,
    err: ProtocolError,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    warn!(
        kind = envelope.kind(),
        error = %err,
        "rejecting invalid inbound extension envelope"
    );
    // Never leave a client hanging when an extension response fails validation.
    if let Envelope::Response(invalid_resp) = envelope
        && let Some(entry) = correlation.remove_by_forwarding_id(&invalid_resp.id)
    {
        if entry.is_upload_dispatch
            && let Some(ref store) = staging.store
        {
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            guard.settle_sent_timeout_or_disconnect(&entry.forwarding_id, current_time_ms());
        }
        let err_env = Envelope::Response(ResponseEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: entry.original_id,
            body: ResponseBody::Error {
                error: ProtocolError::new(
                    ErrorCode::InternalError,
                    format!(
                        "extension returned invalid response envelope: {}",
                        err.message
                    ),
                    false,
                    Outcome::Unknown,
                ),
            },
        });
        send_mandatory_to_client(
            &entry.connection_id,
            &entry.client_session_id,
            err_env,
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }
}

fn handle_extension_response(
    resp: ResponseEnvelope,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    let Some(resolved) = correlation.resolve_response(resp) else {
        debug!("discarding late or unknown extension response");
        return;
    };

    let now_ms = current_time_ms();
    if let Some(ref store) = staging.store {
        settle_response_staging(store, &resolved, now_ms);
    }

    if let Some(client_sess) = clients
        .get(&resolved.connection_id)
        .map(|c| c.client_session_id.clone())
    {
        send_mandatory_to_client(
            &resolved.connection_id,
            &client_sess,
            Envelope::Response(resolved.response),
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }
}

fn settle_response_staging(store: &SharedStagingStore, resolved: &ResolvedResponse, now_ms: u64) {
    if resolved.is_upload_dispatch {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref session) = resolved.session
            && let ResponseBody::Ok { result } = &resolved.response.body
            && let CommandResponse::BrowserUploadFiles(out) = result.as_ref()
        {
            guard.settle_dispatch_ok(&resolved.forwarding_id, out.tab_id, session, now_ms);
        } else if let ResponseBody::Error { error } = &resolved.response.body {
            guard.settle_dispatch_error(&resolved.forwarding_id, error, now_ms);
        } else {
            guard.settle_sent_timeout_or_disconnect(&resolved.forwarding_id, now_ms);
        }
    } else if resolved.command_name == CommandName::BrowserTabRelease
        && let ResponseBody::Ok { ref result } = resolved.response.body
        && let CommandResponse::BrowserTabRelease(out) = result.as_ref()
        && out.closed
    {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        guard.release_for_closed_tab(
            &resolved.client_session_id,
            out.tab_id,
            resolved.session.as_ref(),
            now_ms,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_extension_event<L>(
    ev: EventEnvelope,
    expected_profile_id: &ProfileId,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    on_profile_label: &mut L,
    pending_disconnects: &mut PendingDisconnectQueue,
) where
    L: FnMut(Option<String>),
{
    // Never broadcast ApprovalUpdated to IPC clients (contains approvalId + operationId).
    if matches!(ev.event, BridgeEvent::ApprovalUpdated { .. }) {
        debug!("dropping ApprovalUpdated event from IPC fan-out");
        return;
    }

    if matches!(ev.event, BridgeEvent::ProfileUpdated { .. }) {
        handle_profile_updated_event(ev, expected_profile_id, clients, staging, on_profile_label);
        return;
    }

    let is_critical = matches!(
        ev.event,
        BridgeEvent::SessionPaused { .. }
            | BridgeEvent::SessionResumed { .. }
            | BridgeEvent::DialogOpened { .. }
            | BridgeEvent::DialogClosed { .. }
            | BridgeEvent::HostDraining { .. }
    );
    let env = Envelope::Event(ev);
    if is_critical {
        let targets: Vec<(ConnectionId, String)> = clients
            .values()
            .map(|c| (c.connection_id.clone(), c.client_session_id.clone()))
            .collect();
        for (conn_id, sess_id) in targets {
            let sent = clients
                .get(&conn_id)
                .is_some_and(|c| c.try_send_control(env.clone()));
            if !sent && clients.contains_key(&conn_id) {
                warn!(
                    connection_id = %conn_id,
                    event = env.kind(),
                    "critical control event delivery failed; disconnecting lagging client"
                );
                handle_client_disconnect(
                    &conn_id,
                    &sess_id,
                    "critical control event queue saturated",
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                    pending_disconnects,
                );
            }
        }
    } else {
        for client in clients.values() {
            let _ = client.try_send_event(env.clone());
        }
    }
}

fn handle_profile_updated_event<L>(
    ev: EventEnvelope,
    expected_profile_id: &ProfileId,
    clients: &HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    on_profile_label: &mut L,
) where
    L: FnMut(Option<String>),
{
    let BridgeEvent::ProfileUpdated {
        profile_id,
        profile_label,
        mut settings,
    } = ev.event
    else {
        return;
    };

    if &profile_id == expected_profile_id {
        let Ok(ev_seq) = ev.seq.to_u64() else {
            warn!(seq = %ev.seq.as_str(), "ignoring ProfileUpdated with invalid sequence number");
            return;
        };
        let is_stale_seq = staging
            .latest_received_profile_seq
            .is_some_and(|prev| ev_seq < prev);
        if !is_stale_seq {
            staging.latest_received_profile_seq = Some(ev_seq);
            on_profile_label(profile_label.clone());
            let raw_roots = settings.upload_allowed_roots.clone();
            let canonicalizer = Arc::clone(&staging.hooks.canonicalize_roots);
            let profile_done_tx = staging.profile_done_tx.clone();
            tokio::spawn(async move {
                let result = tokio::task::spawn_blocking(move || canonicalizer(&raw_roots))
                    .await
                    .map_err(|join_err| {
                        format!("uploadAllowedRoots canonicalization task panicked: {join_err}")
                    })
                    .and_then(|res| res);
                let _ = profile_done_tx
                    .send(ProfileCanonicalizationDone {
                        seq: ev_seq,
                        result,
                    })
                    .await;
            });
        } else {
            debug!(
                seq = ev_seq,
                latest_received = ?staging.latest_received_profile_seq,
                "ignoring stale ProfileUpdated with older seq"
            );
        }
    }
    // Strip local host upload roots before IPC fan-out (preserves required field).
    settings.upload_allowed_roots.clear();
    let sanitized = Envelope::Event(EventEnvelope {
        v: ev.v,
        seq: ev.seq,
        timestamp_ms: ev.timestamp_ms,
        event: BridgeEvent::ProfileUpdated {
            profile_id,
            profile_label,
            settings,
        },
    });
    for client in clients.values() {
        let _ = client.try_send_event(sanitized.clone());
    }
}

fn handle_extension_session_closed(
    closed: SessionClosedEnvelope,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    if closed.reason == "tab_closed"
        && let Some(ref store) = staging.store
    {
        let now_ms = current_time_ms();
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        for &tab_id in &closed.tab_ids {
            guard.release_for_closed_tab(
                &closed.client_session_id,
                tab_id,
                closed.session.as_ref(),
                now_ms,
            );
        }
    }

    let targets: Vec<(ConnectionId, String)> = clients
        .values()
        .filter(|c| c.client_session_id == closed.client_session_id)
        .map(|c| (c.connection_id.clone(), c.client_session_id.clone()))
        .collect();
    let env = Envelope::SessionClosed(closed);
    for (conn_id, sess_id) in targets {
        send_mandatory_to_client(
            &conn_id,
            &sess_id,
            env.clone(),
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }
}

fn send_pong(nmh_writer: &NmhWriter, id: String) {
    let pong = Envelope::Pong(PongEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id,
        timestamp_ms: now_safe_u64(),
    });
    let _ = nmh_writer.send_control(pong);
}

fn handle_extension_ping(
    ping: PingEnvelope,
    nmh_writer: &NmhWriter,
    staging: &mut StagingBrokerState,
) {
    if let Some(required_seq) = parse_profile_sync_ping_seq(&ping.id)
        && !staging
            .last_applied_profile_seq
            .is_some_and(|applied| applied >= required_seq)
    {
        if staging.pending_sync_pongs.len() >= MAX_PENDING_SYNC_PONGS {
            staging.pending_sync_pongs.pop_front();
            warn!(
                max = MAX_PENDING_SYNC_PONGS,
                "dropped oldest pending profile-sync ping waiter"
            );
        }
        staging
            .pending_sync_pongs
            .push_back((required_seq, ping.id));
        return;
    }
    send_pong(nmh_writer, ping.id);
}
