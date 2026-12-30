//! Inbound IPC client frame validation, routing, mandatory delivery, and disconnect fencing.

use super::staging_coord::{
    PendingStageWaiter, PendingUploadDispatch, StagingBrokerState, dispatch_stage_request,
    dispatch_upload_request, send_stage_error, settle_disconnected_pending,
};
use super::{current_time_ms, now_safe_u64};
use crate::client_conn::{ClientHandle, ClientInboundMessage};
use crate::correlation::CorrelationTable;
use crate::error::NativeHostError;
use crate::nmh_io::NmhWriter;
use agy_protocol::{
    CancelEnvelope, ClientDisconnectedEnvelope, CommandRequest, ConnectionId, Envelope, ErrorCode,
    Outcome, PROTOCOL_VERSION_MAX, PongEnvelope, ProfileId, ProtocolError, RequestEnvelope,
    ResponseBody, ResponseEnvelope, StageFilesBody, StageFilesRequestEnvelope,
    StageFilesResponseEnvelope, TransportDirection, UploadFilesInput,
};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tracing::{debug, warn};

pub(super) fn handle_client_frame(
    msg: ClientInboundMessage,
    expected_profile_id: &ProfileId,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let connection_id = &msg.connection_id;
    let client_session_id = msg.client_session_id.as_str();
    let received_at = msg.received_at;
    let envelope = *msg.envelope;
    if !clients.contains_key(connection_id) {
        return;
    }

    if let Err(err) = envelope.validate_for_transport(TransportDirection::IpcClientToHost) {
        handle_invalid_client_frame(
            connection_id,
            client_session_id,
            envelope,
            err,
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }

    match envelope {
        Envelope::Request(req) => {
            handle_client_request(
                connection_id,
                client_session_id,
                received_at,
                req,
                expected_profile_id,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        Envelope::Cancel(cancel) => {
            handle_client_cancel(
                connection_id,
                client_session_id,
                cancel,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        Envelope::StageFilesRequest(stage) => {
            handle_client_stage_request(
                connection_id,
                client_session_id,
                received_at,
                stage,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        Envelope::Ping(ping) => {
            if let Some(client) = clients.get(connection_id) {
                let pong = Envelope::Pong(PongEnvelope {
                    v: PROTOCOL_VERSION_MAX,
                    id: ping.id,
                    timestamp_ms: now_safe_u64(),
                });
                let _ = client.try_send_control(pong);
            }
        }
        Envelope::Pong(_) => {
            debug!(connection_id = %connection_id, "received pong from IPC client");
        }
        Envelope::Hello(_) | Envelope::AuthResponse(_) => {
            warn!(
                connection_id = %connection_id,
                kind = envelope.kind(),
                "ignoring unexpected post-handshake frame from IPC client"
            );
        }
        other => {
            warn!(
                connection_id = %connection_id,
                kind = other.kind(),
                "unexpected IPC client envelope after validation"
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_invalid_client_frame(
    connection_id: &ConnectionId,
    client_session_id: &str,
    envelope: Envelope,
    err: ProtocolError,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    warn!(
        connection_id = %connection_id,
        kind = envelope.kind(),
        error = %err,
        "rejecting invalid inbound IPC envelope"
    );
    match envelope {
        Envelope::Request(req) => {
            send_error_response(
                connection_id,
                client_session_id,
                req.id,
                err,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        Envelope::UploadDispatch(upload) => {
            send_error_response(
                connection_id,
                client_session_id,
                upload.id,
                err,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        Envelope::StageFilesRequest(stage) => {
            send_stage_error(
                connection_id,
                client_session_id,
                stage.id,
                err,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_client_request(
    connection_id: &ConnectionId,
    client_session_id: &str,
    received_at: Instant,
    mut req: RequestEnvelope,
    expected_profile_id: &ProfileId,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    if req.connection_id.is_some() {
        send_error_response(
            connection_id,
            client_session_id,
            req.id,
            ProtocolError::new(
                ErrorCode::InvalidParams,
                "IPC client request must not supply connectionId",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }

    if let Some(ref requested) = req.profile_id
        && requested != expected_profile_id
    {
        send_error_response(
            connection_id,
            client_session_id,
            req.id,
            ProtocolError::new(
                ErrorCode::ProfileNotFound,
                format!(
                    "requested profileId {requested} does not match connected profile {expected_profile_id}"
                ),
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }

    if let CommandRequest::BrowserUploadFiles(upload_input) = req.command {
        handle_client_upload_request(
            connection_id,
            client_session_id,
            received_at,
            ClientUploadRequest {
                original_id: req.id,
                profile_id: req.profile_id,
                session: req.session,
                upload_input,
                deadline_ms: req.deadline_ms,
                approval_continuation: req.approval_continuation,
            },
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }

    let original_id = req.id.clone();
    let reg = match correlation.register_request_at(
        connection_id.clone(),
        client_session_id.to_owned(),
        original_id.clone(),
        &req.command,
        received_at,
        req.deadline_ms.get(),
    ) {
        Ok(reg) => reg,
        Err(err) => {
            send_error_response(
                connection_id,
                client_session_id,
                original_id,
                err,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
            return;
        }
    };

    let fwd_id = reg.forwarding_id;
    if matches!(req.command, CommandRequest::BrowserTabRelease(_)) {
        correlation.set_request_session(&fwd_id, req.session.clone());
    }
    req.id = fwd_id.clone();
    req.connection_id = Some(connection_id.clone());
    req.client_session_id = client_session_id.to_owned();

    let outbound = Envelope::Request(req);
    if let Err(err) = nmh_writer.try_send_normal_tracked(
        outbound,
        fwd_id.clone(),
        connection_id.clone(),
        reg.sent_flag,
        reg.deadline,
    ) {
        correlation.remove_by_forwarding_id(&fwd_id);
        send_error_response(
            connection_id,
            client_session_id,
            original_id,
            map_nmh_send_error(err),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
    }
}

struct ClientUploadRequest {
    original_id: String,
    profile_id: Option<ProfileId>,
    session: Option<agy_protocol::SessionHandle>,
    upload_input: UploadFilesInput,
    deadline_ms: agy_protocol::SafeU64,
    approval_continuation: Option<agy_protocol::ApprovalContinuation>,
}

#[allow(clippy::too_many_arguments)]
fn handle_client_upload_request(
    connection_id: &ConnectionId,
    client_session_id: &str,
    received_at: Instant,
    upload: ClientUploadRequest,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let ClientUploadRequest {
        original_id,
        profile_id,
        session,
        upload_input,
        deadline_ms,
        approval_continuation,
    } = upload;
    let Some(session) = session else {
        send_error_response(
            connection_id,
            client_session_id,
            original_id,
            ProtocolError::new(
                ErrorCode::InvalidParams,
                "browser_upload_files requires an active session handle",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    };
    if staging.store.is_none() {
        send_error_response(
            connection_id,
            client_session_id,
            original_id,
            ProtocolError::new(
                ErrorCode::FileAccessDenied,
                "file staging store is not initialized",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }
    let reg = match correlation.register_upload_dispatch_at(
        connection_id.clone(),
        client_session_id.to_owned(),
        original_id.clone(),
        session.clone(),
        received_at,
        deadline_ms.get(),
    ) {
        Ok(reg) => reg,
        Err(err) => {
            send_error_response(
                connection_id,
                client_session_id,
                original_id,
                err,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
            return;
        }
    };
    let pending_upload = PendingUploadDispatch {
        connection_id: connection_id.clone(),
        client_session_id: client_session_id.to_owned(),
        request_id: original_id,
        forwarding_id: reg.forwarding_id,
        sent_flag: reg.sent_flag,
        profile_id,
        session,
        upload_input,
        deadline_ms,
        approval_continuation,
        deadline: reg.deadline,
    };
    if staging.is_policy_update_pending() {
        staging.pending_upload_dispatches.push_back(pending_upload);
        return;
    }
    dispatch_upload_request(pending_upload, nmh_writer, correlation, clients, staging);
}

fn handle_client_cancel(
    connection_id: &ConnectionId,
    client_session_id: &str,
    mut cancel: CancelEnvelope,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let Some(fwd_id) =
        correlation.lookup_cancel_target(connection_id, client_session_id, &cancel.request_id)
    else {
        cancel_local_stage_request(
            connection_id,
            client_session_id,
            &cancel.request_id,
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    };
    // Queued `browser_upload_files` dispatches are already reserved in `correlation`
    // but have not been enqueued onto the NMH writer yet.
    if let Some(pos) = staging.pending_upload_dispatches.iter().position(|w| {
        w.forwarding_id == fwd_id
            && &w.connection_id == connection_id
            && w.client_session_id == client_session_id
    }) {
        let removed = staging.pending_upload_dispatches.remove(pos).unwrap();
        correlation.remove_by_forwarding_id(&removed.forwarding_id);
        send_error_response(
            &removed.connection_id,
            &removed.client_session_id,
            removed.request_id,
            ProtocolError::new(
                ErrorCode::Cancelled,
                "upload dispatch cancelled before policy update completed",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }
    // Remove directly from the unsent NMH normal queue if it has not been dequeued yet.
    if nmh_writer.cancel_normal_by_forwarding_id(&fwd_id) {
        if let Some(removed) = correlation.remove_by_forwarding_id(&fwd_id) {
            if removed.is_upload_dispatch
                && let Some(ref store) = staging.store
            {
                let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
                guard.settle_unsent_cancel(&fwd_id);
            }
            send_error_response(
                connection_id,
                client_session_id,
                removed.original_id,
                ProtocolError::new(
                    ErrorCode::Cancelled,
                    "request cancelled before transmission to extension",
                    false,
                    Outcome::NotStarted,
                ),
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        return;
    }
    cancel.request_id = fwd_id;
    cancel.client_session_id = client_session_id.to_owned();
    if let Err(err) = nmh_writer.send_control(Envelope::Cancel(cancel)) {
        warn!(error = %err, "failed to forward cancel on control lane");
    }
}

fn cancel_local_stage_request(
    connection_id: &ConnectionId,
    client_session_id: &str,
    request_id: &str,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    if let Some(pos) = staging.pending_stage_requests.iter().position(|w| {
        &w.connection_id == connection_id
            && w.client_session_id == client_session_id
            && w.request_id == request_id
    }) {
        let removed = staging.pending_stage_requests.remove(pos).unwrap();
        correlation.release_local_stage_request(&removed.connection_id, &removed.request_id);
        send_stage_error(
            &removed.connection_id,
            &removed.client_session_id,
            removed.request_id,
            ProtocolError::new(
                ErrorCode::Cancelled,
                "file staging cancelled before worker start",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }
    if let Some(task) = staging.active_tasks.values_mut().find(|t| {
        &t.connection_id == connection_id
            && t.client_session_id == client_session_id
            && t.request_id == request_id
            && !t.cancelled
            && !t.timed_out
            && !t.disconnected
    }) {
        task.cancelled = true;
        task.cancel.cancel();
        let req_id = task.request_id.clone();
        correlation.release_local_stage_request(connection_id, &req_id);
        send_stage_error(
            connection_id,
            client_session_id,
            req_id,
            ProtocolError::new(
                ErrorCode::Cancelled,
                "file staging cancelled by client",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }
    debug!(
        connection_id = %connection_id,
        request_id = %request_id,
        "ignoring cancel with no matching in-flight request"
    );
}

#[allow(clippy::too_many_arguments)]
fn handle_client_stage_request(
    connection_id: &ConnectionId,
    client_session_id: &str,
    received_at: Instant,
    stage: StageFilesRequestEnvelope,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    if staging.store.is_none() {
        send_stage_error(
            connection_id,
            client_session_id,
            stage.id,
            ProtocolError::new(
                ErrorCode::FileAccessDenied,
                "file staging store is not initialized",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }
    if let Err(err) = correlation.register_local_stage_request(
        connection_id.clone(),
        client_session_id.to_owned(),
        stage.id.clone(),
    ) {
        send_stage_error(
            connection_id,
            client_session_id,
            stage.id,
            err,
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }
    let deadline = received_at
        .checked_add(staging.staging_timeout)
        .unwrap_or_else(|| received_at + Duration::from_secs(30));
    if staging.is_policy_update_pending() {
        staging
            .pending_stage_requests
            .push_back(PendingStageWaiter {
                connection_id: connection_id.clone(),
                client_session_id: client_session_id.to_owned(),
                request_id: stage.id,
                source_paths: stage.source_paths,
                deadline,
            });
        return;
    }
    dispatch_stage_request(
        connection_id.clone(),
        client_session_id.to_owned(),
        stage.id,
        stage.source_paths,
        deadline,
        nmh_writer,
        correlation,
        clients,
        staging,
    );
}

pub(super) fn send_mandatory_to_client(
    connection_id: &ConnectionId,
    client_session_id: &str,
    envelope: Envelope,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let is_bulk_response = matches!(
        envelope,
        Envelope::Response(ResponseEnvelope {
            body: ResponseBody::Ok { .. },
            ..
        }) | Envelope::StageFilesResponse(StageFilesResponseEnvelope {
            body: StageFilesBody::Ok { .. },
            ..
        })
    );
    let sent = clients.get(connection_id).is_some_and(|client| {
        if is_bulk_response {
            client.try_send_response(envelope.clone())
        } else {
            client.try_send_control(envelope.clone())
        }
    });
    if !sent && clients.contains_key(connection_id) {
        // If a bulk response failed to fit, emit a tiny PAYLOAD_TOO_LARGE on the
        // reserved control lane instead of tearing down the client connection.
        if is_bulk_response && let Some(client) = clients.get(connection_id) {
            let fallback = match &envelope {
                Envelope::Response(resp) => Some(Envelope::Response(ResponseEnvelope {
                    v: PROTOCOL_VERSION_MAX,
                    id: resp.id.clone(),
                    body: ResponseBody::Error {
                        error: ProtocolError::new(
                            ErrorCode::PayloadTooLarge,
                            "response exceeded client outbound queue budget",
                            false,
                            Outcome::Unknown,
                        ),
                    },
                })),
                Envelope::StageFilesResponse(stage) => {
                    Some(Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                        v: PROTOCOL_VERSION_MAX,
                        id: stage.id.clone(),
                        body: StageFilesBody::Error {
                            error: ProtocolError::new(
                                ErrorCode::PayloadTooLarge,
                                "stage_files_response exceeded client outbound queue budget",
                                false,
                                Outcome::NotStarted,
                            ),
                        },
                    }))
                }
                _ => None,
            };
            if let Some(err_env) = fallback
                && client.try_send_control(err_env)
            {
                warn!(
                    connection_id = %connection_id,
                    "bulk response budget full; sent PAYLOAD_TOO_LARGE fallback on control lane"
                );
                return;
            }
        }
        warn!(
            connection_id = %connection_id,
            "mandatory control delivery failed; disconnecting client deterministically"
        );
        handle_client_disconnect(
            connection_id,
            client_session_id,
            "control queue saturated or closed",
            nmh_writer,
            correlation,
            clients,
            staging,
        );
    }
}

pub(super) fn handle_client_disconnect(
    connection_id: &ConnectionId,
    client_session_id: &str,
    reason: &str,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let Some(handle) = clients.remove(connection_id) else {
        return;
    };
    handle.abort();

    staging.cancel_client_tasks(connection_id);

    // Remove unsent queued requests before sending client_disconnected on the control lane.
    let cancelled_unsent = nmh_writer.cancel_normal_by_connection_id(connection_id);
    let pending = correlation.disconnect_client(connection_id);
    settle_disconnected_pending(&staging.store, &pending, current_time_ms());
    debug!(
        connection_id = %connection_id,
        cancelled_unsent,
        pending_cleaned = pending.len(),
        reason = %reason,
        "IPC client disconnected; emitting connection-fenced client_disconnected"
    );

    emit_client_disconnected(nmh_writer, client_session_id, connection_id, reason);
}

pub(super) fn emit_client_disconnected(
    nmh_writer: &NmhWriter,
    client_session_id: &str,
    connection_id: &ConnectionId,
    reason: &str,
) {
    let env = Envelope::ClientDisconnected(ClientDisconnectedEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_session_id: client_session_id.to_owned(),
        connection_id: connection_id.clone(),
        reason: reason.to_owned(),
    });
    if let Err(err) = nmh_writer.send_control(env) {
        debug!(error = %err, "could not emit client_disconnected (nmh writer closed)");
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn send_error_response(
    connection_id: &ConnectionId,
    client_session_id: &str,
    id: String,
    error: ProtocolError,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let resp = Envelope::Response(ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id,
        body: ResponseBody::Error { error },
    });
    send_mandatory_to_client(
        connection_id,
        client_session_id,
        resp,
        nmh_writer,
        correlation,
        clients,
        staging,
    );
}

pub(super) fn map_nmh_send_error(err: NativeHostError) -> ProtocolError {
    match err {
        NativeHostError::Framing(agy_protocol::FramingError::FrameTooLarge { .. }) => {
            ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                err.to_string(),
                false,
                Outcome::NotStarted,
            )
        }
        NativeHostError::WriterClosed | NativeHostError::Shutdown => ProtocolError::new(
            ErrorCode::IpcDisconnected,
            "native messaging host connection closed",
            false,
            Outcome::NotStarted,
        ),
        NativeHostError::Protocol(proto) => proto,
        other => ProtocolError::new(
            ErrorCode::InternalError,
            other.to_string(),
            false,
            Outcome::NotStarted,
        ),
    }
}
