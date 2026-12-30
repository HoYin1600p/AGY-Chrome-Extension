//! Per-client IPC connection reader/writer tasks with RAII byte-budget accounting,
//! a small reserved control lane, and a separate response+event bulk pool.
//!
//! Aggregate limits match protocol caps exactly:
//! - Per client: `2 MiB` control + `30 MiB` bulk (response + event) = `32 MiB`
//! - Global:     `6 MiB` control + `90 MiB` bulk (response + event) = `96 MiB`
//!
//! Within the bulk pool, droppable `event` frames are admitted only below
//! `21 MiB / client` (`63 MiB` global), reserving `9 MiB / client` (`27 MiB`
//! global) headroom for large screenshot responses (up to exact 8 MiB base64
//! JSON frames) and multiple queued responses.

use agy_protocol::{
    ConnectionId, Envelope, MAX_GLOBAL_QUEUED_BYTES, MAX_IPC_FRAME_BYTES,
    MAX_QUEUED_BYTES_PER_CLIENT, TransportDirection, read_frame_async, write_frame_async,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

/// Bounded control queue depth per IPC client.
pub const CLIENT_CONTROL_CHANNEL_CAPACITY: usize = 256;

/// Bounded response queue depth per IPC client.
pub const CLIENT_RESPONSE_CHANNEL_CAPACITY: usize = 128;

/// Bounded normal event queue depth per IPC client.
pub const CLIENT_EVENT_CHANNEL_CAPACITY: usize = 256;

/// Maximum time a single non-drain write to an IPC client may block.
pub const CLIENT_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// Reserved small control-lane byte budget per connected IPC client (2 MiB).
pub const DEFAULT_CONTROL_BYTES_PER_CLIENT: usize = 2 * 1024 * 1024;

/// Bulk response+event byte budget per connected IPC client (30 MiB).
pub const DEFAULT_BULK_BYTES_PER_CLIENT: usize =
    MAX_QUEUED_BYTES_PER_CLIENT - DEFAULT_CONTROL_BYTES_PER_CLIENT;

/// Soft admission cap for droppable events inside the per-client bulk pool (21 MiB),
/// leaving 9 MiB headroom so an exact 8 MiB-base64 screenshot JSON frame fits.
pub const DEFAULT_EVENT_SOFT_CAP_PER_CLIENT: usize = 21 * 1024 * 1024;

/// Reserved global small control-lane byte budget across all clients (6 MiB).
pub const DEFAULT_GLOBAL_CONTROL_BYTES: usize = 6 * 1024 * 1024;

/// Global bulk response+event byte budget across all clients (90 MiB).
pub const DEFAULT_GLOBAL_BULK_BYTES: usize = MAX_GLOBAL_QUEUED_BYTES - DEFAULT_GLOBAL_CONTROL_BYTES;

/// Soft admission cap for droppable events inside the global bulk pool (63 MiB),
/// leaving 27 MiB global headroom for bulk responses.
pub const DEFAULT_GLOBAL_EVENT_SOFT_CAP: usize = 63 * 1024 * 1024;

/// Per-lane byte limits whose aggregate equals `MAX_QUEUED_BYTES_PER_CLIENT` (32 MiB)
/// and `MAX_GLOBAL_QUEUED_BYTES` (96 MiB).
#[derive(Debug, Clone, Copy)]
pub struct LaneBudgets {
    pub control_per_client: usize,
    pub control_global: usize,
    pub bulk_per_client: usize,
    pub bulk_global: usize,
    pub event_soft_per_client: usize,
    pub event_soft_global: usize,
}

impl Default for LaneBudgets {
    fn default() -> Self {
        Self {
            control_per_client: DEFAULT_CONTROL_BYTES_PER_CLIENT,
            control_global: DEFAULT_GLOBAL_CONTROL_BYTES,
            bulk_per_client: DEFAULT_BULK_BYTES_PER_CLIENT,
            bulk_global: DEFAULT_GLOBAL_BULK_BYTES,
            event_soft_per_client: DEFAULT_EVENT_SOFT_CAP_PER_CLIENT,
            event_soft_global: DEFAULT_GLOBAL_EVENT_SOFT_CAP,
        }
    }
}

/// Shared global queued-byte counters across all connected IPC clients.
#[derive(Debug, Clone)]
pub struct SharedClientBudgets {
    pub limits: LaneBudgets,
    control_global: Arc<AtomicUsize>,
    bulk_global: Arc<AtomicUsize>,
}

impl Default for SharedClientBudgets {
    fn default() -> Self {
        Self::new(LaneBudgets::default())
    }
}

impl SharedClientBudgets {
    /// Create shared global budget counters with explicit lane limits.
    #[must_use]
    pub fn new(limits: LaneBudgets) -> Self {
        Self {
            limits,
            control_global: Arc::new(AtomicUsize::new(0)),
            bulk_global: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Current globally queued bytes in the small reserved control lane.
    #[must_use]
    pub fn control_bytes(&self) -> usize {
        self.control_global.load(Ordering::Acquire)
    }

    /// Current globally queued bytes in the bulk response+event pool.
    #[must_use]
    pub fn bulk_bytes(&self) -> usize {
        self.bulk_global.load(Ordering::Acquire)
    }
}

/// Inbound message decoded from an authenticated IPC client, stamped with
/// `received_at` immediately upon frame decode so ingress queue time counts
/// against `RequestEnvelope.deadline_ms`.
#[derive(Debug)]
pub struct ClientInboundMessage {
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    pub received_at: Instant,
    pub envelope: Box<Envelope>,
}

/// Dedicated disconnect notification guaranteed not to be dropped by a full
/// inbound request queue.
#[derive(Debug, Clone)]
pub struct ClientDisconnectNotice {
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy)]
enum BudgetPool {
    Control,
    BulkResponse,
    BulkEvent,
}

#[derive(Debug)]
struct OutboundFrame {
    envelope: Envelope,
    byte_len: usize,
}

#[derive(Debug, Default)]
struct ClientByteState {
    closed: bool,
    control: usize,
    bulk: usize,
}

struct ClientAccounting {
    state: Mutex<ClientByteState>,
    global: SharedClientBudgets,
}

impl ClientAccounting {
    fn new(global: SharedClientBudgets) -> Self {
        Self {
            state: Mutex::new(ClientByteState::default()),
            global,
        }
    }

    fn is_closed(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).closed
    }

    fn reserve(&self, pool: BudgetPool, byte_len: usize) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed {
            return false;
        }
        let (client_cur, client_limit, global_counter, global_limit) = match pool {
            BudgetPool::Control => (
                &mut guard.control,
                self.global.limits.control_per_client,
                self.global.control_global.as_ref(),
                self.global.limits.control_global,
            ),
            BudgetPool::BulkResponse => (
                &mut guard.bulk,
                self.global.limits.bulk_per_client,
                self.global.bulk_global.as_ref(),
                self.global.limits.bulk_global,
            ),
            BudgetPool::BulkEvent => (
                &mut guard.bulk,
                self.global.limits.event_soft_per_client,
                self.global.bulk_global.as_ref(),
                self.global.limits.event_soft_global,
            ),
        };
        let Some(next_client) = client_cur.checked_add(byte_len) else {
            return false;
        };
        if next_client > client_limit || !try_add_global(global_counter, byte_len, global_limit) {
            return false;
        }
        *client_cur = next_client;
        true
    }

    fn release(&self, pool: BudgetPool, byte_len: usize) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (client_cur, global_counter) = match pool {
            BudgetPool::Control => (&mut guard.control, &self.global.control_global),
            BudgetPool::BulkResponse | BudgetPool::BulkEvent => {
                (&mut guard.bulk, &self.global.bulk_global)
            }
        };
        let actual = (*client_cur).min(byte_len);
        if actual > 0 {
            *client_cur -= actual;
            global_counter.fetch_sub(actual, Ordering::AcqRel);
        }
    }

    fn close_and_release_all(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.closed = true;
        let rem_control = std::mem::take(&mut guard.control);
        let rem_bulk = std::mem::take(&mut guard.bulk);
        if rem_control > 0 {
            self.global
                .control_global
                .fetch_sub(rem_control, Ordering::AcqRel);
        }
        if rem_bulk > 0 {
            self.global
                .bulk_global
                .fetch_sub(rem_bulk, Ordering::AcqRel);
        }
    }
}

/// RAII guard releasing all remaining per-client bytes when `writer_task` exits
/// for any reason (normal exit, write error, timeout, panic, or task abort).
struct BudgetGuard {
    accounting: Arc<ClientAccounting>,
}

impl Drop for BudgetGuard {
    fn drop(&mut self) {
        self.accounting.close_and_release_all();
    }
}

fn try_add_global(counter: &AtomicUsize, delta: usize, max: usize) -> bool {
    let mut cur = counter.load(Ordering::Relaxed);
    loop {
        let Some(next) = cur.checked_add(delta) else {
            return false;
        };
        if next > max {
            return false;
        }
        match counter.compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Relaxed) {
            Ok(_) => return true,
            Err(observed) => cur = observed,
        }
    }
}

/// Handle to a single authenticated IPC client managed by the broker.
pub struct ClientHandle {
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    control_tx: mpsc::Sender<OutboundFrame>,
    response_tx: mpsc::Sender<OutboundFrame>,
    event_tx: mpsc::Sender<OutboundFrame>,
    accounting: Arc<ClientAccounting>,
    disconnect_sent: Arc<AtomicBool>,
    cancel: CancellationToken,
    reader_task: JoinHandle<()>,
    writer_task: JoinHandle<()>,
}

impl ClientHandle {
    /// Spawn dedicated reader and writer tasks for an authenticated IPC stream.
    pub fn spawn<S>(
        connection_id: ConnectionId,
        client_session_id: String,
        stream: S,
        inbound_tx: mpsc::Sender<ClientInboundMessage>,
        disconnect_tx: mpsc::UnboundedSender<ClientDisconnectNotice>,
        global_budgets: SharedClientBudgets,
    ) -> Self
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (read_half, write_half) = tokio::io::split(stream);
        let (control_tx, control_rx) =
            mpsc::channel::<OutboundFrame>(CLIENT_CONTROL_CHANNEL_CAPACITY);
        let (response_tx, response_rx) =
            mpsc::channel::<OutboundFrame>(CLIENT_RESPONSE_CHANNEL_CAPACITY);
        let (event_tx, event_rx) = mpsc::channel::<OutboundFrame>(CLIENT_EVENT_CHANNEL_CAPACITY);

        let accounting = Arc::new(ClientAccounting::new(global_budgets));
        let disconnect_sent = Arc::new(AtomicBool::new(false));
        let cancel = CancellationToken::new();

        // Reader task: stamps `received_at` immediately upon decode.
        let reader_task = tokio::spawn(run_client_reader(ReaderTaskArgs {
            read_half,
            connection_id: connection_id.clone(),
            client_session_id: client_session_id.clone(),
            inbound_tx,
            disconnect_tx: disconnect_tx.clone(),
            disconnect_sent: Arc::clone(&disconnect_sent),
            accounting: Arc::clone(&accounting),
            cancel: cancel.clone(),
        }));

        // Writer task: strict priority `control` > `response` > `event`.
        let writer_task = tokio::spawn(run_client_writer(WriterTaskArgs {
            write_half,
            connection_id: connection_id.clone(),
            client_session_id: client_session_id.clone(),
            control_rx,
            response_rx,
            event_rx,
            accounting: Arc::clone(&accounting),
            disconnect_tx,
            disconnect_sent: Arc::clone(&disconnect_sent),
            cancel: cancel.clone(),
        }));

        Self {
            connection_id,
            client_session_id,
            control_tx,
            response_tx,
            event_tx,
            accounting,
            disconnect_sent,
            cancel,
            reader_task,
            writer_task,
        }
    }

    fn try_send_on_lane(
        &self,
        pool: BudgetPool,
        tx: &mpsc::Sender<OutboundFrame>,
        envelope: Envelope,
    ) -> bool {
        if self.accounting.is_closed() {
            return false;
        }
        let Some(byte_len) = validate_outbound_ipc(&envelope) else {
            return false;
        };
        if !self.accounting.reserve(pool, byte_len) {
            match pool {
                BudgetPool::Control => warn!(
                    connection_id = %self.connection_id,
                    bytes = byte_len,
                    "ipc client reserved control byte budget exceeded"
                ),
                BudgetPool::BulkResponse => warn!(
                    connection_id = %self.connection_id,
                    bytes = byte_len,
                    "ipc client bulk response budget exceeded"
                ),
                BudgetPool::BulkEvent => debug!(
                    connection_id = %self.connection_id,
                    "dropping broadcast event for slow client (event soft cap full)"
                ),
            }
            return false;
        }
        match tx.try_send(OutboundFrame { envelope, byte_len }) {
            Ok(()) => true,
            Err(_) => {
                self.accounting.release(pool, byte_len);
                if matches!(pool, BudgetPool::BulkEvent) {
                    debug!(
                        connection_id = %self.connection_id,
                        "dropping broadcast event for slow client (event channel full)"
                    );
                }
                false
            }
        }
    }

    /// Try to enqueue a small critical control frame (`pong`, `session_closed`,
    /// `host.draining`, `session.paused`, `session.resumed`, `dialog.opened`,
    /// `dialog.closed`, compact errors) on the reserved `2 MiB / 6 MiB` control lane.
    pub fn try_send_control(&self, envelope: Envelope) -> bool {
        self.try_send_on_lane(BudgetPool::Control, &self.control_tx, envelope)
    }

    /// Try to enqueue a command or staging response on the `30 MiB / 90 MiB`
    /// bulk pool (can consume the `9 MiB / 27 MiB` headroom reserved above the
    /// event soft cap).
    pub fn try_send_response(&self, envelope: Envelope) -> bool {
        self.try_send_on_lane(BudgetPool::BulkResponse, &self.response_tx, envelope)
    }

    /// Try to enqueue a droppable non-critical browser event inside the
    /// `21 MiB / 63 MiB` soft cap of the bulk pool.
    pub fn try_send_event(&self, envelope: Envelope) -> bool {
        self.try_send_on_lane(BudgetPool::BulkEvent, &self.event_tx, envelope)
    }

    /// Cancel reader/writer tasks and release all remaining queued byte budgets immediately.
    pub fn abort(self) {
        self.disconnect_sent.store(true, Ordering::Release);
        self.accounting.close_and_release_all();
        self.cancel.cancel();
        self.reader_task.abort();
        self.writer_task.abort();
    }

    /// Signal stop and wait up to `timeout` for queued frames to flush before aborting.
    pub async fn drain_and_abort(self, timeout: Duration) {
        self.disconnect_sent.store(true, Ordering::Release);
        let cancel = self.cancel.clone();
        let reader_task = self.reader_task;
        let mut writer_task = self.writer_task;
        let accounting = self.accounting;

        drop(self.control_tx);
        drop(self.response_tx);
        drop(self.event_tx);

        if !accounting.is_closed() {
            let _ = tokio::time::timeout(timeout, &mut writer_task).await;
        }
        writer_task.abort();
        cancel.cancel();
        reader_task.abort();
        accounting.close_and_release_all();
    }
}

struct ReaderTaskArgs<R> {
    read_half: R,
    connection_id: ConnectionId,
    client_session_id: String,
    inbound_tx: mpsc::Sender<ClientInboundMessage>,
    disconnect_tx: mpsc::UnboundedSender<ClientDisconnectNotice>,
    disconnect_sent: Arc<AtomicBool>,
    accounting: Arc<ClientAccounting>,
    cancel: CancellationToken,
}

async fn run_client_reader<R>(mut args: ReaderTaskArgs<R>)
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let reason = loop {
        tokio::select! {
            biased;
            _ = args.cancel.cancelled() => break "connection closed".to_owned(),
            res = read_frame_async::<_, Envelope>(&mut args.read_half, MAX_IPC_FRAME_BYTES) => {
                match res {
                    Ok(Some(envelope)) => {
                        let received_at = Instant::now();
                        let msg = ClientInboundMessage {
                            connection_id: args.connection_id.clone(),
                            client_session_id: args.client_session_id.clone(),
                            received_at,
                            envelope: Box::new(envelope),
                        };
                        if args.inbound_tx.send(msg).await.is_err() {
                            break "broker stopped".to_owned();
                        }
                    }
                    Ok(None) => break "client closed connection".to_owned(),
                    Err(err) => {
                        warn!(
                            connection_id = %args.connection_id,
                            error = %err,
                            "ipc client reader error"
                        );
                        break format!("ipc read error: {err}");
                    }
                }
            }
        }
    };
    args.accounting.close_and_release_all();
    args.cancel.cancel();
    emit_disconnect_once(
        &args.disconnect_sent,
        &args.disconnect_tx,
        args.connection_id,
        args.client_session_id,
        reason,
    );
}

struct WriterTaskArgs<W> {
    write_half: W,
    connection_id: ConnectionId,
    client_session_id: String,
    control_rx: mpsc::Receiver<OutboundFrame>,
    response_rx: mpsc::Receiver<OutboundFrame>,
    event_rx: mpsc::Receiver<OutboundFrame>,
    accounting: Arc<ClientAccounting>,
    disconnect_tx: mpsc::UnboundedSender<ClientDisconnectNotice>,
    disconnect_sent: Arc<AtomicBool>,
    cancel: CancellationToken,
}

fn try_pop_lane(
    rx: &mut mpsc::Receiver<OutboundFrame>,
    open: &mut bool,
    pool: BudgetPool,
) -> Option<(BudgetPool, OutboundFrame)> {
    if !*open {
        return None;
    }
    match rx.try_recv() {
        Ok(item) => Some((pool, item)),
        Err(mpsc::error::TryRecvError::Disconnected) => {
            *open = false;
            None
        }
        Err(mpsc::error::TryRecvError::Empty) => None,
    }
}

async fn next_outbound_frame<W>(
    args: &mut WriterTaskArgs<W>,
    open: &mut [bool; 3],
) -> Option<(BudgetPool, OutboundFrame)> {
    loop {
        if let Some(item) = try_pop_lane(&mut args.control_rx, &mut open[0], BudgetPool::Control)
            .or_else(|| {
                try_pop_lane(
                    &mut args.response_rx,
                    &mut open[1],
                    BudgetPool::BulkResponse,
                )
            })
        {
            return Some(item);
        }
        if !open[0] && !open[1] && !open[2] {
            return None;
        }
        tokio::select! {
            biased;
            _ = args.cancel.cancelled() => return None,
            item = args.control_rx.recv(), if open[0] => match item {
                Some(frame) => return Some((BudgetPool::Control, frame)),
                None => open[0] = false,
            },
            item = args.response_rx.recv(), if open[1] => match item {
                Some(frame) => return Some((BudgetPool::BulkResponse, frame)),
                None => open[1] = false,
            },
            item = args.event_rx.recv(), if open[2] => match item {
                Some(frame) => return Some((BudgetPool::BulkEvent, frame)),
                None => open[2] = false,
            },
        }
    }
}

async fn run_client_writer<W>(mut args: WriterTaskArgs<W>)
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    let _budget_guard = BudgetGuard {
        accounting: Arc::clone(&args.accounting),
    };
    let mut open = [true, true, true];

    while let Some((pool, frame)) = next_outbound_frame(&mut args, &mut open).await {
        args.accounting.release(pool, frame.byte_len);

        let write_res = tokio::select! {
            biased;
            _ = args.cancel.cancelled() => break,
            res = tokio::time::timeout(
                CLIENT_WRITE_TIMEOUT,
                write_frame_async(&mut args.write_half, &frame.envelope, MAX_IPC_FRAME_BYTES),
            ) => res,
        };

        let disconnect_reason = match write_res {
            Ok(Ok(())) => continue,
            Ok(Err(err)) => {
                debug!(
                    connection_id = %args.connection_id,
                    error = %err,
                    "ipc client write failed; cancelling reader"
                );
                format!("ipc write error: {err}")
            }
            Err(_elapsed) => {
                warn!(
                    connection_id = %args.connection_id,
                    "ipc client write timed out; disconnecting slow peer"
                );
                "ipc write timed out".to_owned()
            }
        };
        args.cancel.cancel();
        emit_disconnect_once(
            &args.disconnect_sent,
            &args.disconnect_tx,
            args.connection_id,
            args.client_session_id,
            disconnect_reason,
        );
        break;
    }
}

fn emit_disconnect_once(
    flag: &AtomicBool,
    tx: &mpsc::UnboundedSender<ClientDisconnectNotice>,
    connection_id: ConnectionId,
    client_session_id: String,
    reason: String,
) {
    if !flag.swap(true, Ordering::AcqRel) {
        let _ = tx.send(ClientDisconnectNotice {
            connection_id,
            client_session_id,
            reason,
        });
    }
}

fn validate_outbound_ipc(envelope: &Envelope) -> Option<usize> {
    if let Err(err) = envelope.validate_for_transport(TransportDirection::IpcHostToClient) {
        warn!(kind = envelope.kind(), error = %err, "refusing invalid outbound IPC envelope");
        return None;
    }
    let payload = match serde_json::to_vec(envelope) {
        Ok(bytes) => bytes,
        Err(err) => {
            warn!(kind = envelope.kind(), error = %err, "failed to serialize outbound IPC envelope");
            return None;
        }
    };
    if payload.is_empty() || payload.len() > MAX_IPC_FRAME_BYTES {
        warn!(
            kind = envelope.kind(),
            len = payload.len(),
            "refusing outbound IPC envelope outside size bounds"
        );
        return None;
    }
    Some(payload.len().saturating_add(4))
}

#[cfg(test)]
mod tests {
    use super::*;
    use agy_protocol::{
        BridgeEvent, BrowserSessionId, CommandResponse, DocumentGeneration, EventEnvelope,
        PROTOCOL_VERSION_MAX, PongEnvelope, ProfileId, ResponseBody, ResponseEnvelope, SafeU64,
        ScreenshotFormat, ScreenshotOutput, SequenceNumber,
    };

    fn sample_event(seq: u64, pad_len: usize) -> Envelope {
        Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(seq),
            timestamp_ms: SafeU64::new(1000).unwrap(),
            event: BridgeEvent::SessionPaused {
                profile_id: ProfileId::new("prof_1").unwrap(),
                browser_session_id: BrowserSessionId::new("bsess_1").unwrap(),
                reason: Some("x".repeat(pad_len)),
            },
        })
    }

    fn sample_pong(id: &str) -> Envelope {
        Envelope::Pong(PongEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: id.to_owned(),
            timestamp_ms: SafeU64::new(1000).unwrap(),
        })
    }

    fn sample_screenshot_response(id: String, data_base64: String, byte_length: u32) -> Envelope {
        Envelope::Response(ResponseEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id,
            body: ResponseBody::Ok {
                result: Box::new(CommandResponse::BrowserScreenshot(ScreenshotOutput {
                    tab_id: 1,
                    document_generation: DocumentGeneration::from_u64(1),
                    format: ScreenshotFormat::Png,
                    width: 1280,
                    height: 720,
                    device_pixel_ratio: 1.0,
                    mime_type: "image/png".to_owned(),
                    data_base64,
                    annotated: false,
                    byte_length,
                })),
            },
        })
    }

    fn spawn_test_handle(
        conn_id: &str,
        session_id: &str,
        budgets: SharedClientBudgets,
        duplex_buf: usize,
    ) -> (ClientHandle, tokio::io::DuplexStream) {
        let (server_end, client_end) = tokio::io::duplex(duplex_buf);
        let (inbound_tx, _inbound_rx) = mpsc::channel(8);
        let (disconnect_tx, _disconnect_rx) = mpsc::unbounded_channel();
        let handle = ClientHandle::spawn(
            ConnectionId::new(conn_id).unwrap(),
            session_id.to_owned(),
            server_end,
            inbound_tx,
            disconnect_tx,
            budgets,
        );
        (handle, client_end)
    }

    async fn abort_and_assert_zero_budgets(handle: ClientHandle, budgets: &SharedClientBudgets) {
        handle.abort();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(budgets.control_bytes(), 0);
        assert_eq!(budgets.bulk_bytes(), 0);
    }

    #[tokio::test]
    async fn abort_releases_global_bytes_and_event_saturation_never_starves_control_or_response() {
        let budgets = SharedClientBudgets::new(LaneBudgets {
            control_per_client: 4096,
            control_global: 4096,
            bulk_per_client: 2048,
            bulk_global: 2048,
            event_soft_per_client: 600,
            event_soft_global: 600,
        });
        let (handle, _stalled_peer) =
            spawn_test_handle("conn_budget_1", "sess-1", budgets.clone(), 64);

        let mut rejected_event = false;
        for i in 1..=20 {
            if !handle.try_send_event(sample_event(i, 256)) {
                rejected_event = true;
                break;
            }
        }
        assert!(rejected_event, "event lane must enforce its soft cap");

        // Control lane and bulk response headroom MUST both still accept frames.
        assert!(handle.try_send_control(sample_pong("ctrl-ok")));
        assert!(handle.try_send_response(sample_event(999, 512)));

        abort_and_assert_zero_budgets(handle, &budgets).await;
    }

    #[tokio::test]
    async fn bulk_pool_fits_exact_8mib_screenshot_and_multiple_responses() {
        let budgets = SharedClientBudgets::default();
        let (handle, mut client_end) =
            spawn_test_handle("conn_big_resp", "sess-big", budgets.clone(), 64 * 1024);

        // Build screenshot responses whose base64 payload matches the 8 MiB boundary (~8.39 MB JSON).
        let target_b64 = 8_388_608usize;
        let byte_length = u32::try_from(target_b64 * 3 / 4).unwrap();
        let b64 = "A".repeat(target_b64);
        for i in 1..=3 {
            let env = sample_screenshot_response(format!("shot-{i}"), b64.clone(), byte_length);
            assert!(
                handle.try_send_response(env),
                "response #{i} (~8.39 MB) must fit inside 30 MiB bulk pool"
            );
        }

        // Verify all 3 arrive cleanly without disconnecting.
        for i in 1..=3 {
            let env: Envelope = tokio::time::timeout(
                Duration::from_secs(5),
                read_frame_async(&mut client_end, MAX_IPC_FRAME_BYTES),
            )
            .await
            .expect("read timeout")
            .expect("read ok")
            .expect("non-eof");
            match env {
                Envelope::Response(r) => assert_eq!(r.id, format!("shot-{i}")),
                other => panic!("unexpected frame: {other:?}"),
            }
        }

        abort_and_assert_zero_budgets(handle, &budgets).await;
    }

    #[test]
    fn default_lane_budgets_match_aggregate_protocol_caps() {
        let b = LaneBudgets::default();
        assert_eq!(
            b.control_per_client + b.bulk_per_client,
            MAX_QUEUED_BYTES_PER_CLIENT
        );
        assert_eq!(b.control_global + b.bulk_global, MAX_GLOBAL_QUEUED_BYTES);
        assert!(b.event_soft_per_client < b.bulk_per_client);
        assert!(b.event_soft_global < b.bulk_global);
        assert_eq!(b.control_per_client, 2 * 1024 * 1024);
        assert_eq!(b.bulk_per_client, 30 * 1024 * 1024);
        assert_eq!(b.event_soft_per_client, 21 * 1024 * 1024);
        assert_eq!(b.event_soft_global, 63 * 1024 * 1024);
    }

    #[tokio::test]
    async fn exact_8mib_screenshot_fits_when_event_soft_cap_is_saturated() {
        let budgets = SharedClientBudgets::default();
        let (handle, _stalled_peer) =
            spawn_test_handle("conn_sat_shot", "sess-sat", budgets.clone(), 64);

        // Fill the 21 MiB event soft cap using large event frames.
        let mut rejected_event = false;
        for i in 1..=300 {
            if !handle.try_send_event(sample_event(i, 512 * 1024)) {
                rejected_event = true;
                break;
            }
        }
        assert!(rejected_event, "event soft cap must reject once saturated");

        // Exact 8 MiB base64 screenshot JSON (~8,388,892 bytes) MUST still fit
        // in the reserved 9 MiB bulk response headroom.
        let target_b64 = 8_388_608usize;
        let shot = sample_screenshot_response(
            "shot-at-cap".to_owned(),
            "A".repeat(target_b64),
            u32::try_from(target_b64 * 3 / 4).unwrap(),
        );
        assert!(
            handle.try_send_response(shot),
            "8 MiB-base64 screenshot must fit even when event soft cap is saturated"
        );

        abort_and_assert_zero_budgets(handle, &budgets).await;
    }
}
