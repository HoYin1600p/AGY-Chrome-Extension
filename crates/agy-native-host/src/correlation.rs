//! Host-assigned forwarding ID correlation, deadline expiry, and disconnect cleanup.
//!
//! Multiple IPC clients can independently submit request ID `"1"` concurrently.
//! The broker maps each in-flight request to a host-prefixed monotonic forwarding
//! ID (`fwd-<hex8>-<seq>`) so IDs never collide across host restarts, rewrites
//! `cancel` targets to the forwarding ID, restores the client's original ID on
//! response, expires overdue entries, and silently discards late responses for
//! disconnected clients.

use agy_protocol::{
    CommandName, CommandRequest, ConnectionId, ErrorCode, Outcome, PROTOCOL_VERSION_MAX,
    ProtocolError, ResponseBody, ResponseEnvelope, ResumedSessionInfo, SessionHandle,
};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use uuid::Uuid;

/// Metadata retained for one in-flight client request forwarded to the extension.
#[derive(Debug, Clone)]
pub struct PendingRequest {
    pub forwarding_id: String,
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    pub original_id: String,
    pub command_name: CommandName,
    pub mutating: bool,
    /// `true` when forwarded as `Envelope::UploadDispatch` (tracked by `StagingStore`).
    pub is_upload_dispatch: bool,
    /// Request session handle (used to settle `UploadDispatch` / `BrowserTabRelease`).
    pub session: Option<SessionHandle>,
    /// Shared with the NMH writer queue; set to `true` only when dequeued to write.
    pub sent: Arc<AtomicBool>,
    pub deadline: Instant,
}

impl PendingRequest {
    /// Return `true` only if the request was dequeued by the NMH writer thread.
    #[must_use]
    pub fn was_sent(&self) -> bool {
        self.sent.load(Ordering::Acquire)
    }
}

/// Pending `resume_sessions_request` awaiting `resume_sessions_response`.
struct PendingResume {
    connection_id: ConnectionId,
    reply: oneshot::Sender<Vec<ResumedSessionInfo>>,
}

/// Outcome of registering a new client request in the correlation table.
#[derive(Debug, Clone)]
pub struct RegisteredRequest {
    pub forwarding_id: String,
    pub sent_flag: Arc<AtomicBool>,
    pub deadline: Instant,
}

/// Outcome of correlating an extension `response` back to its owning IPC client.
#[derive(Debug)]
pub struct ResolvedResponse {
    pub forwarding_id: String,
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    pub command_name: CommandName,
    pub is_upload_dispatch: bool,
    pub session: Option<SessionHandle>,
    pub response: ResponseEnvelope,
}

/// Stateful table correlating client requests, cancels, deadlines, and resume relays.
pub struct CorrelationTable {
    host_prefix: String,
    next_fwd_seq: u64,
    next_resume_seq: u64,
    by_fwd_id: HashMap<String, PendingRequest>,
    by_client_id: HashMap<(ConnectionId, String), String>,
    local_stage_requests: HashMap<(ConnectionId, String), String>,
    resumes: HashMap<String, PendingResume>,
}

impl Default for CorrelationTable {
    fn default() -> Self {
        Self::new()
    }
}

impl CorrelationTable {
    /// Create an empty correlation table with a fresh random 8-hex host prefix.
    #[must_use]
    pub fn new() -> Self {
        let raw = Uuid::new_v4().simple().to_string();
        Self::with_host_prefix(raw[..8].to_owned())
    }

    /// Create a correlation table with an explicit prefix (for deterministic tests).
    #[must_use]
    pub fn with_host_prefix(host_prefix: String) -> Self {
        Self {
            host_prefix,
            next_fwd_seq: 0,
            next_resume_seq: 0,
            by_fwd_id: HashMap::new(),
            by_client_id: HashMap::new(),
            local_stage_requests: HashMap::new(),
            resumes: HashMap::new(),
        }
    }

    /// Random 8-hex per-host prefix embedded in every `fwd-<hex8>-<seq>` ID.
    #[must_use]
    pub fn host_prefix(&self) -> &str {
        &self.host_prefix
    }

    /// Number of currently in-flight forwarded requests.
    #[must_use]
    pub fn pending_count(&self) -> usize {
        self.by_fwd_id.len()
    }

    /// Number of currently pending resume relays.
    #[must_use]
    pub fn pending_resume_count(&self) -> usize {
        self.resumes.len()
    }

    fn is_client_request_id_in_use(&self, key: &(ConnectionId, String)) -> bool {
        self.by_client_id.contains_key(key) || self.local_stage_requests.contains_key(key)
    }

    /// Reserve `(connection_id, original_id)` in the shared per-connection request-ID
    /// namespace for a locally handled `stage_files_request`.
    pub fn register_local_stage_request(
        &mut self,
        connection_id: ConnectionId,
        client_session_id: String,
        original_id: String,
    ) -> Result<(), ProtocolError> {
        let key = (connection_id, original_id);
        if self.is_client_request_id_in_use(&key) {
            let duplicate_id = &key.1;
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                format!("duplicate in-flight request id {duplicate_id:?} for connection"),
                false,
                Outcome::NotStarted,
            ));
        }
        self.local_stage_requests.insert(key, client_session_id);
        Ok(())
    }

    /// Release a previously reserved local `stage_files_request` ID.
    pub fn release_local_stage_request(
        &mut self,
        connection_id: &ConnectionId,
        original_id: &str,
    ) -> bool {
        self.local_stage_requests
            .remove(&(connection_id.clone(), original_id.to_owned()))
            .is_some()
    }

    /// Allocate a unique `fwd-<hex8>-<seq>` ID for `(connection_id, original_id)`
    /// using an explicit receipt timestamp so ingress queue delay counts against
    /// `deadline_ms`.
    pub fn register_request_at(
        &mut self,
        connection_id: ConnectionId,
        client_session_id: String,
        original_id: String,
        command: &CommandRequest,
        received_at: Instant,
        deadline_ms: u64,
    ) -> Result<RegisteredRequest, ProtocolError> {
        let key = (connection_id.clone(), original_id.clone());
        if self.is_client_request_id_in_use(&key) {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                format!("duplicate in-flight request id {original_id:?} for connection"),
                false,
                Outcome::NotStarted,
            ));
        }
        self.next_fwd_seq = self.next_fwd_seq.wrapping_add(1);
        let forwarding_id = format!("fwd-{}-{}", self.host_prefix, self.next_fwd_seq);
        let sent_flag = Arc::new(AtomicBool::new(false));
        let deadline = received_at
            .checked_add(Duration::from_millis(deadline_ms))
            .unwrap_or_else(|| received_at + Duration::from_secs(300));
        let entry = PendingRequest {
            forwarding_id: forwarding_id.clone(),
            connection_id,
            client_session_id,
            original_id,
            command_name: command.name(),
            mutating: is_mutating_command(command),
            is_upload_dispatch: false,
            session: None,
            sent: Arc::clone(&sent_flag),
            deadline,
        };
        self.by_client_id.insert(key, forwarding_id.clone());
        self.by_fwd_id.insert(forwarding_id.clone(), entry);
        Ok(RegisteredRequest {
            forwarding_id,
            sent_flag,
            deadline,
        })
    }

    /// Attach a `SessionHandle` to a newly registered request (for `BrowserTabRelease` cleanup).
    pub fn set_request_session(&mut self, forwarding_id: &str, session: Option<SessionHandle>) {
        if let Some(entry) = self.by_fwd_id.get_mut(forwarding_id) {
            entry.session = session;
        }
    }

    /// Register an `Envelope::UploadDispatch` request with explicit upload metadata.
    pub fn register_upload_dispatch_at(
        &mut self,
        connection_id: ConnectionId,
        client_session_id: String,
        original_id: String,
        session: SessionHandle,
        received_at: Instant,
        deadline_ms: u64,
    ) -> Result<RegisteredRequest, ProtocolError> {
        let key = (connection_id.clone(), original_id.clone());
        if self.is_client_request_id_in_use(&key) {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                format!("duplicate in-flight request id {original_id:?} for connection"),
                false,
                Outcome::NotStarted,
            ));
        }
        self.next_fwd_seq = self.next_fwd_seq.wrapping_add(1);
        let forwarding_id = format!("fwd-{}-{}", self.host_prefix, self.next_fwd_seq);
        let sent_flag = Arc::new(AtomicBool::new(false));
        let deadline = received_at
            .checked_add(Duration::from_millis(deadline_ms))
            .unwrap_or_else(|| received_at + Duration::from_secs(300));
        let entry = PendingRequest {
            forwarding_id: forwarding_id.clone(),
            connection_id,
            client_session_id,
            original_id,
            command_name: CommandName::BrowserUploadFiles,
            mutating: true,
            is_upload_dispatch: true,
            session: Some(session),
            sent: Arc::clone(&sent_flag),
            deadline,
        };
        self.by_client_id.insert(key, forwarding_id.clone());
        self.by_fwd_id.insert(forwarding_id.clone(), entry);
        Ok(RegisteredRequest {
            forwarding_id,
            sent_flag,
            deadline,
        })
    }

    /// Allocate a unique `fwd-<hex8>-<seq>` ID anchored at `Instant::now()`.
    pub fn register_request(
        &mut self,
        connection_id: ConnectionId,
        client_session_id: String,
        original_id: String,
        command: &CommandRequest,
        deadline_ms: u64,
    ) -> Result<RegisteredRequest, ProtocolError> {
        self.register_request_at(
            connection_id,
            client_session_id,
            original_id,
            command,
            Instant::now(),
            deadline_ms,
        )
    }

    /// Remove and return a pending request by forwarding ID.
    pub fn remove_by_forwarding_id(&mut self, forwarding_id: &str) -> Option<PendingRequest> {
        let entry = self.by_fwd_id.remove(forwarding_id)?;
        self.by_client_id
            .remove(&(entry.connection_id.clone(), entry.original_id.clone()));
        Some(entry)
    }

    /// Resolve a `response` from the extension back to its owning IPC client.
    ///
    /// Rewrites `response.id` to the client's original request ID. Returns
    /// `None` if no matching entry exists (for example, late response after
    /// client disconnect or timeout).
    pub fn resolve_response(&mut self, mut response: ResponseEnvelope) -> Option<ResolvedResponse> {
        let entry = self.remove_by_forwarding_id(&response.id)?;
        response.id = entry.original_id;
        Some(ResolvedResponse {
            forwarding_id: entry.forwarding_id,
            connection_id: entry.connection_id,
            client_session_id: entry.client_session_id,
            command_name: entry.command_name,
            is_upload_dispatch: entry.is_upload_dispatch,
            session: entry.session,
            response,
        })
    }

    /// Look up the host forwarding ID for a client `cancel` request.
    ///
    /// Strictly requires matching `connection_id`, `original_id`, and `client_session_id`.
    #[must_use]
    pub fn lookup_cancel_target(
        &self,
        connection_id: &ConnectionId,
        client_session_id: &str,
        original_id: &str,
    ) -> Option<String> {
        let fwd_id = self
            .by_client_id
            .get(&(connection_id.clone(), original_id.to_owned()))?;
        let entry = self.by_fwd_id.get(fwd_id)?;
        if entry.client_session_id != client_session_id {
            return None;
        }
        Some(fwd_id.clone())
    }

    /// Register a `resume_sessions_request` relay and return its `res-<hex8>-<seq>` ID
    /// and response receiver.
    pub fn register_resume(
        &mut self,
        connection_id: ConnectionId,
    ) -> (String, oneshot::Receiver<Vec<ResumedSessionInfo>>) {
        self.next_resume_seq = self.next_resume_seq.wrapping_add(1);
        let res_id = format!("res-{}-{}", self.host_prefix, self.next_resume_seq);
        let (tx, rx) = oneshot::channel();
        self.resumes.insert(
            res_id.clone(),
            PendingResume {
                connection_id,
                reply: tx,
            },
        );
        (res_id, rx)
    }

    /// Complete a pending resume relay if both `id` and `connection_id` match.
    pub fn resolve_resume(
        &mut self,
        id: &str,
        connection_id: &ConnectionId,
        resumed: Vec<ResumedSessionInfo>,
    ) -> bool {
        let Some(existing) = self.resumes.get(id) else {
            return false;
        };
        if &existing.connection_id != connection_id {
            return false;
        }
        if let Some(pending) = self.resumes.remove(id) {
            return pending.reply.send(resumed).is_ok();
        }
        false
    }

    /// Cancel and remove a pending resume relay (e.g., on timeout).
    pub fn remove_resume(&mut self, id: &str) {
        self.resumes.remove(id);
    }

    /// Remove and return all requests whose deadline has expired as of `now`.
    pub fn expire_overdue(&mut self, now: Instant) -> Vec<PendingRequest> {
        let expired_ids: Vec<String> = self
            .by_fwd_id
            .iter()
            .filter_map(|(id, entry)| {
                if entry.deadline <= now {
                    Some(id.clone())
                } else {
                    None
                }
            })
            .collect();

        let mut removed = Vec::with_capacity(expired_ids.len());
        for id in expired_ids {
            if let Some(entry) = self.remove_by_forwarding_id(&id) {
                removed.push(entry);
            }
        }
        removed
    }

    /// Remove all pending requests and resume relays belonging to `connection_id`.
    pub fn disconnect_client(&mut self, connection_id: &ConnectionId) -> Vec<PendingRequest> {
        let fwd_ids: Vec<String> = self
            .by_fwd_id
            .iter()
            .filter_map(|(fwd_id, entry)| {
                if &entry.connection_id == connection_id {
                    Some(fwd_id.clone())
                } else {
                    None
                }
            })
            .collect();

        let mut removed = Vec::with_capacity(fwd_ids.len());
        for fwd_id in fwd_ids {
            if let Some(entry) = self.remove_by_forwarding_id(&fwd_id) {
                removed.push(entry);
            }
        }

        self.local_stage_requests
            .retain(|(conn, _), _| conn != connection_id);
        self.resumes
            .retain(|_, pending| &pending.connection_id != connection_id);

        removed
    }

    /// Remove and return every remaining in-flight request (used on host drain).
    pub fn drain_all(&mut self) -> Vec<PendingRequest> {
        self.by_client_id.clear();
        self.local_stage_requests.clear();
        self.resumes.clear();
        self.by_fwd_id.drain().map(|(_, entry)| entry).collect()
    }
}

/// Build an `IPC_DISCONNECTED` response envelope for a pending request.
#[must_use]
pub fn disconnected_response(pending: &PendingRequest, reason: &str) -> ResponseEnvelope {
    let outcome = if !pending.was_sent() {
        Outcome::NotStarted
    } else {
        Outcome::Unknown
    };
    ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: pending.original_id.clone(),
        body: ResponseBody::Error {
            error: ProtocolError::new(
                ErrorCode::IpcDisconnected,
                reason.to_owned(),
                false,
                outcome,
            ),
        },
    }
}

/// Build a `TIMEOUT` response envelope for an expired pending request.
#[must_use]
pub fn timeout_response(pending: &PendingRequest) -> ResponseEnvelope {
    let outcome = if !pending.was_sent() {
        Outcome::NotStarted
    } else {
        Outcome::Unknown
    };
    ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: pending.original_id.clone(),
        body: ResponseBody::Error {
            error: ProtocolError::new(
                ErrorCode::Timeout,
                "request deadline expired before extension responded",
                false,
                outcome,
            ),
        },
    }
}

/// Return `true` if a command may mutate browser or extension state.
#[must_use]
pub fn is_mutating_command(command: &CommandRequest) -> bool {
    match command {
        CommandRequest::BrowserStatus(_)
        | CommandRequest::BrowserTabList(_)
        | CommandRequest::BrowserSnapshot(_)
        | CommandRequest::BrowserReadText(_)
        | CommandRequest::BrowserScreenshot(_)
        | CommandRequest::BrowserDownloads(_)
        | CommandRequest::BrowserWait(_) => false,
        CommandRequest::BrowserConsole(input) => input.clear.unwrap_or(false),
        CommandRequest::BrowserNetwork(input) => input.clear.unwrap_or(false),
        CommandRequest::BrowserTabOpen(_)
        | CommandRequest::BrowserTabClaim(_)
        | CommandRequest::BrowserTabRelease(_)
        | CommandRequest::BrowserNavigate(_)
        | CommandRequest::BrowserClick(_)
        | CommandRequest::BrowserType(_)
        | CommandRequest::BrowserPressKey(_)
        | CommandRequest::BrowserFillForm(_)
        | CommandRequest::BrowserPointer(_)
        | CommandRequest::BrowserScroll(_)
        | CommandRequest::BrowserDialog(_)
        | CommandRequest::BrowserUploadFiles(_)
        | CommandRequest::BrowserEval(_)
        | CommandRequest::BrowserRequestHuman(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agy_protocol::{CommandName, NavigateAction, NavigateInput, StatusInput};

    fn conn(id: &str) -> ConnectionId {
        ConnectionId::new(id).expect("valid connection id")
    }

    #[test]
    fn isolates_identical_request_ids_with_random_host_prefix() {
        let mut table = CorrelationTable::new();
        assert_eq!(table.host_prefix().len(), 8);
        assert!(
            table
                .host_prefix()
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        );

        let req_a = table
            .register_request(
                conn("conn_a"),
                "sess-a".to_owned(),
                "1".to_owned(),
                &CommandRequest::BrowserStatus(StatusInput {}),
                30_000,
            )
            .unwrap();
        let req_b = table
            .register_request(
                conn("conn_b"),
                "sess-b".to_owned(),
                "1".to_owned(),
                &CommandRequest::BrowserStatus(StatusInput {}),
                30_000,
            )
            .unwrap();
        assert!(
            req_a
                .forwarding_id
                .starts_with(&format!("fwd-{}-", table.host_prefix()))
        );
        assert_ne!(req_a.forwarding_id, req_b.forwarding_id);

        let err = table
            .register_request(
                conn("conn_a"),
                "sess-a".to_owned(),
                "1".to_owned(),
                &CommandRequest::BrowserStatus(StatusInput {}),
                30_000,
            )
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidParams);

        let resolved_b = table
            .resolve_response(ResponseEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: req_b.forwarding_id.clone(),
                body: ResponseBody::Error {
                    error: ProtocolError::new(
                        ErrorCode::Timeout,
                        "timed out",
                        false,
                        Outcome::Unknown,
                    ),
                },
            })
            .expect("must resolve b");
        assert_eq!(resolved_b.connection_id, conn("conn_b"));
        assert_eq!(resolved_b.response.id, "1");
        assert_eq!(table.pending_count(), 1);
    }

    #[test]
    fn cancel_rewrite_and_disconnect_cleanup() {
        let mut table = CorrelationTable::new();
        let nav = CommandRequest::BrowserNavigate(NavigateInput {
            tab_id: 7,
            action: NavigateAction::Reload,
            url: None,
            wait_until: None,
        });
        let reg = table
            .register_request(
                conn("conn_1"),
                "sess-1".to_owned(),
                "42".to_owned(),
                &nav,
                30_000,
            )
            .unwrap();
        reg.sent_flag.store(true, Ordering::Release);

        assert_eq!(
            table.lookup_cancel_target(&conn("conn_1"), "sess-1", "42"),
            Some(reg.forwarding_id.clone())
        );
        assert_eq!(
            table.lookup_cancel_target(&conn("conn_1"), "wrong-sess", "42"),
            None
        );

        let removed = table.disconnect_client(&conn("conn_1"));
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].command_name, CommandName::BrowserNavigate);
        assert!(removed[0].mutating);
        assert!(removed[0].was_sent());
        let resp = disconnected_response(&removed[0], "client disconnected");
        match resp.body {
            ResponseBody::Error { error } => {
                assert_eq!(error.code, ErrorCode::IpcDisconnected);
                assert_eq!(error.outcome, Outcome::Unknown);
            }
            other => panic!("unexpected response: {other:?}"),
        }

        // Late response after disconnect must be silently dropped.
        assert!(
            table
                .resolve_response(ResponseEnvelope {
                    v: PROTOCOL_VERSION_MAX,
                    id: reg.forwarding_id,
                    body: ResponseBody::Error {
                        error: ProtocolError::new(
                            ErrorCode::Cancelled,
                            "late",
                            false,
                            Outcome::Unknown,
                        ),
                    },
                })
                .is_none()
        );
    }

    #[test]
    fn unsent_request_reports_not_started_and_expires_on_deadline() {
        let mut table = CorrelationTable::new();
        let _reg = table
            .register_request(
                conn("conn_1"),
                "sess-1".to_owned(),
                "9".to_owned(),
                &CommandRequest::BrowserStatus(StatusInput {}),
                5,
            )
            .unwrap();

        let expired = table.expire_overdue(Instant::now() + Duration::from_millis(50));
        assert_eq!(expired.len(), 1);
        let resp = timeout_response(&expired[0]);
        match resp.body {
            ResponseBody::Error { error } => {
                assert_eq!(error.code, ErrorCode::Timeout);
                assert_eq!(error.outcome, Outcome::NotStarted);
            }
            other => panic!("unexpected response: {other:?}"),
        }

        // Verify elapsed ingress time anchored at `received_at` is not reset.
        let _reg2 = table
            .register_request_at(
                conn("conn_1"),
                "sess-1".to_owned(),
                "10".to_owned(),
                &CommandRequest::BrowserStatus(StatusInput {}),
                Instant::now() - Duration::from_millis(200),
                100,
            )
            .unwrap();
        assert_eq!(table.expire_overdue(Instant::now()).len(), 1);
    }

    #[test]
    fn shared_request_id_namespace_covers_stage_upload_and_ordinary_requests() {
        let mut table = CorrelationTable::new();
        let make_upload = |table: &mut CorrelationTable, c: &str, id: &str| {
            table.register_upload_dispatch_at(
                conn(c),
                "sess-1".to_owned(),
                id.to_owned(),
                SessionHandle::new("sess_h_1").unwrap(),
                Instant::now(),
                30_000,
            )
        };

        // 1. Local stage reserves "req-1"; duplicate stage, upload, and ordinary request all fail.
        table
            .register_local_stage_request(conn("c1"), "sess-1".to_owned(), "req-1".to_owned())
            .unwrap();
        let dup_stage = table
            .register_local_stage_request(conn("c1"), "sess-1".to_owned(), "req-1".to_owned())
            .unwrap_err();
        assert_eq!(dup_stage.code, ErrorCode::InvalidParams);
        assert_eq!(dup_stage.outcome, Outcome::NotStarted);

        let dup_upload = make_upload(&mut table, "c1", "req-1").unwrap_err();
        assert_eq!(dup_upload.code, ErrorCode::InvalidParams);
        assert_eq!(dup_upload.outcome, Outcome::NotStarted);

        let dup_req = table
            .register_request(
                conn("c1"),
                "sess-1".to_owned(),
                "req-1".to_owned(),
                &CommandRequest::BrowserStatus(StatusInput {}),
                30_000,
            )
            .unwrap_err();
        assert_eq!(dup_req.code, ErrorCode::InvalidParams);
        assert_eq!(dup_req.outcome, Outcome::NotStarted);

        // Different connection may use the same request ID concurrently.
        table
            .register_local_stage_request(conn("c2"), "sess-2".to_owned(), "req-1".to_owned())
            .unwrap();

        // Releasing c1 allows reuse while c2 remains reserved.
        assert!(table.release_local_stage_request(&conn("c1"), "req-1"));
        assert!(!table.release_local_stage_request(&conn("c1"), "req-1"));

        // 2. Upload reserves "req-1" on c1; stage fails with InvalidParams (NotStarted).
        let up = make_upload(&mut table, "c1", "req-1").unwrap();
        let stage_vs_upload = table
            .register_local_stage_request(conn("c1"), "sess-1".to_owned(), "req-1".to_owned())
            .unwrap_err();
        assert_eq!(stage_vs_upload.code, ErrorCode::InvalidParams);
        assert_eq!(stage_vs_upload.outcome, Outcome::NotStarted);
        assert!(table.remove_by_forwarding_id(&up.forwarding_id).is_some());

        // 3. Ordinary request reserves "req-2" on c1; stage fails.
        let req2 = table
            .register_request(
                conn("c1"),
                "sess-1".to_owned(),
                "req-2".to_owned(),
                &CommandRequest::BrowserStatus(StatusInput {}),
                30_000,
            )
            .unwrap();
        let stage_vs_req = table
            .register_local_stage_request(conn("c1"), "sess-1".to_owned(), "req-2".to_owned())
            .unwrap_err();
        assert_eq!(stage_vs_req.code, ErrorCode::InvalidParams);
        assert_eq!(stage_vs_req.outcome, Outcome::NotStarted);
        assert!(table.remove_by_forwarding_id(&req2.forwarding_id).is_some());

        // 4. disconnect_client clears only the disconnected connection's local stage IDs.
        table
            .register_local_stage_request(conn("c1"), "sess-1".to_owned(), "req-dc".to_owned())
            .unwrap();
        let _ = table.disconnect_client(&conn("c1"));
        table
            .register_local_stage_request(conn("c1"), "sess-1".to_owned(), "req-dc".to_owned())
            .unwrap();
        assert!(
            table
                .register_local_stage_request(conn("c2"), "sess-2".to_owned(), "req-1".to_owned())
                .is_err()
        );

        // 5. drain_all clears all remaining local stage IDs.
        let _ = table.drain_all();
        table
            .register_local_stage_request(conn("c2"), "sess-2".to_owned(), "req-1".to_owned())
            .unwrap();
    }
}
