//! Bounded concurrent canonicalization of `uploadAllowedRoots` entries.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tracing::warn;

/// Maximum wall-clock time spent canonicalizing a single `uploadAllowedRoots` entry
/// before skipping it with a warning (prevents unreachable network/UNC shares from
/// hanging `spawn_blocking` or stalling the extension's 5 s settings-sync pong).
pub const PER_ROOT_CANONICALIZE_TIMEOUT: Duration = Duration::from_millis(1_000);

/// Maximum aggregate wall-clock time spent canonicalizing all `uploadAllowedRoots`
/// entries in a single `ProfileUpdated` event (must stay well under the extension's
/// 5 s settings-sync `Pong` deadline).
pub const AGGREGATE_CANONICALIZE_TIMEOUT: Duration = Duration::from_millis(2_500);

/// Hard cap on simultaneously stuck detached root-canonicalization helper threads.
const MAX_INFLIGHT_CANON_THREADS: usize = 32;

static INFLIGHT_CANON_THREADS: AtomicUsize = AtomicUsize::new(0);

struct CanonThreadSlot;

impl CanonThreadSlot {
    fn try_acquire() -> Option<(Self, usize)> {
        let prev = INFLIGHT_CANON_THREADS.fetch_add(1, Ordering::SeqCst);
        if prev >= MAX_INFLIGHT_CANON_THREADS {
            INFLIGHT_CANON_THREADS.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some((Self, prev))
    }
}

impl Drop for CanonThreadSlot {
    fn drop(&mut self) {
        INFLIGHT_CANON_THREADS.fetch_sub(1, Ordering::SeqCst);
    }
}

enum CanonWorkerEvent {
    Ok {
        index: usize,
        resolved: Vec<PathBuf>,
    },
    Panicked {
        index: usize,
    },
}

struct CanonWorkerGuard {
    index: usize,
    slot: Option<CanonThreadSlot>,
    tx: Option<std::sync::mpsc::Sender<CanonWorkerEvent>>,
}

impl CanonWorkerGuard {
    fn complete(mut self, resolved: Vec<PathBuf>) {
        // Release the thread slot before notifying the coordinator so a queued root
        // can reuse it immediately upon wake-up.
        drop(self.slot.take());
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(CanonWorkerEvent::Ok {
                index: self.index,
                resolved,
            });
        }
    }
}

impl Drop for CanonWorkerGuard {
    fn drop(&mut self) {
        drop(self.slot.take());
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(CanonWorkerEvent::Panicked { index: self.index });
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct CanonDrainStats {
    accepted_pending: usize,
    released_slots: usize,
}

fn timeout_ms(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

fn canon_panicked_err(root: &str) -> String {
    warn!(
        root = %root,
        "uploadAllowedRoot canonicalization helper panicked; failing profile closed"
    );
    format!("uploadAllowedRoot canonicalization helper panicked for root {root:?}")
}

fn canon_disconnected_err(remaining: usize) -> String {
    warn!(
        remaining,
        "uploadAllowedRoot canonicalization helper exited unexpectedly; failing profile closed"
    );
    "uploadAllowedRoot canonicalization helper exited unexpectedly".to_owned()
}

fn handle_canon_worker_event(
    event: CanonWorkerEvent,
    entries: &[String],
    pending: &mut HashMap<usize, Instant>,
    results: &mut [Option<Vec<PathBuf>>],
    stats: Option<&mut CanonDrainStats>,
) -> Result<(), String> {
    match event {
        CanonWorkerEvent::Ok { index, resolved } => {
            // `CanonWorkerGuard::complete` released its thread slot before sending `Ok`,
            // even when `index` already expired out of `pending`.
            if let Some(stats) = stats {
                stats.released_slots += 1;
                if pending.remove(&index).is_some() {
                    results[index] = Some(resolved);
                    stats.accepted_pending += 1;
                }
            } else if pending.remove(&index).is_some() {
                results[index] = Some(resolved);
            }
            Ok(())
        }
        CanonWorkerEvent::Panicked { index } => Err(canon_panicked_err(&entries[index])),
    }
}

fn drain_canon_events(
    rx: &std::sync::mpsc::Receiver<CanonWorkerEvent>,
    entries: &[String],
    pending: &mut HashMap<usize, Instant>,
    results: &mut [Option<Vec<PathBuf>>],
) -> Result<CanonDrainStats, String> {
    let mut stats = CanonDrainStats::default();
    loop {
        match rx.try_recv() {
            Ok(event) => {
                handle_canon_worker_event(event, entries, pending, results, Some(&mut stats))?;
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => break,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                if !pending.is_empty() {
                    return Err(canon_disconnected_err(pending.len()));
                }
                break;
            }
        }
    }
    Ok(stats)
}

fn expire_canon_deadlines(
    entries: &[String],
    pending: &mut HashMap<usize, Instant>,
    now: Instant,
    per_root_timeout: Duration,
    aggregate_deadline: Instant,
    aggregate_timeout: Duration,
) -> bool {
    let mut expired_any = false;
    let expired_indices: Vec<usize> = pending
        .iter()
        .filter_map(|(&idx, &deadline)| (deadline <= now).then_some(idx))
        .collect();
    for idx in expired_indices {
        pending.remove(&idx);
        expired_any = true;
        if now >= aggregate_deadline {
            warn!(
                root = %entries[idx],
                aggregate_timeout_ms = timeout_ms(aggregate_timeout),
                "aggregate canonicalization deadline elapsed; skipping slow root"
            );
        } else {
            warn!(
                root = %entries[idx],
                timeout_ms = timeout_ms(per_root_timeout),
                "timed out canonicalizing uploadAllowedRoot; skipping slow root"
            );
        }
    }
    expired_any
}

fn collect_unique_roots(raw_roots: &[String]) -> Vec<String> {
    let mut seen_inputs: HashSet<&str> = HashSet::new();
    let mut entries: Vec<String> = Vec::new();
    for raw in raw_roots {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen_inputs.insert(trimmed) {
            entries.push(trimmed.to_owned());
        }
    }
    entries
}

struct CanonSpawnState<'a, F> {
    entries: &'a [String],
    resolver: &'a Arc<F>,
    tx_opt: Option<std::sync::mpsc::Sender<CanonWorkerEvent>>,
    next_idx: usize,
    pending: HashMap<usize, Instant>,
    per_root_timeout: Duration,
    aggregate_deadline: Instant,
    aggregate_timeout: Duration,
}

impl<F> CanonSpawnState<'_, F>
where
    F: Fn(&[String]) -> Vec<PathBuf> + Send + Sync + 'static,
{
    fn spawn_ready(&mut self) {
        while self.next_idx < self.entries.len() {
            if Instant::now() >= self.aggregate_deadline {
                for skipped in &self.entries[self.next_idx..] {
                    warn!(
                        root = %skipped,
                        aggregate_timeout_ms = timeout_ms(self.aggregate_timeout),
                        "aggregate canonicalization deadline elapsed; skipping remaining uploadAllowedRoot"
                    );
                }
                self.next_idx = self.entries.len();
                break;
            }
            let Some((slot, _prev)) = CanonThreadSlot::try_acquire() else {
                if self.pending.is_empty() {
                    let active = INFLIGHT_CANON_THREADS.load(Ordering::SeqCst);
                    for skipped in &self.entries[self.next_idx..] {
                        warn!(
                            root = %skipped,
                            active,
                            max = MAX_INFLIGHT_CANON_THREADS,
                            "too many stuck root-canonicalization threads; skipping uploadAllowedRoot"
                        );
                    }
                    self.next_idx = self.entries.len();
                }
                break;
            };

            let index = self.next_idx;
            let owned = self.entries[index].clone();
            let resolver_clone = Arc::clone(self.resolver);
            let Some(worker_tx) = self.tx_opt.as_ref().cloned() else {
                drop(slot);
                self.next_idx = self.entries.len();
                break;
            };
            match std::thread::Builder::new()
                .name("agy-root-canon".to_owned())
                .spawn(move || {
                    let guard = CanonWorkerGuard {
                        index,
                        slot: Some(slot),
                        tx: Some(worker_tx),
                    };
                    let resolved = resolver_clone(std::slice::from_ref(&owned));
                    guard.complete(resolved);
                }) {
                Ok(_detached) => {
                    let root_deadline =
                        (Instant::now() + self.per_root_timeout).min(self.aggregate_deadline);
                    self.pending.insert(index, root_deadline);
                }
                Err(err) => {
                    warn!(
                        root = %self.entries[index],
                        error = %err,
                        "failed to spawn canonicalization helper thread; skipping root"
                    );
                }
            }
            self.next_idx += 1;
        }
        if self.next_idx >= self.entries.len() {
            self.tx_opt.take();
        }
    }

    fn has_more(&self) -> bool {
        self.next_idx < self.entries.len()
    }
}

fn dedup_canon_results(results: Vec<Option<Vec<PathBuf>>>) -> Vec<PathBuf> {
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();
    let mut out: Vec<PathBuf> = Vec::new();
    for resolved in results.into_iter().flatten() {
        for path in resolved {
            if seen_paths.insert(path.clone()) {
                out.push(path);
            }
        }
    }
    out
}

/// Canonicalize `raw_roots` concurrently (bounded by `MAX_INFLIGHT_CANON_THREADS`)
/// with both a per-root timeout and a single aggregate wall-clock deadline.
///
/// Slow or unreachable entries are skipped with a warning while valid entries are
/// preserved in order and deduplicated. Any helper-thread panic or unexpected
/// disconnect returns `Err(...)` so the caller fails closed for the whole profile.
pub fn canonicalize_roots_with_timeouts<F>(
    raw_roots: &[String],
    per_root_timeout: Duration,
    aggregate_timeout: Duration,
    resolver: F,
) -> Result<Vec<PathBuf>, String>
where
    F: Fn(&[String]) -> Vec<PathBuf> + Send + Sync + 'static,
{
    let aggregate_deadline = Instant::now() + aggregate_timeout;
    let entries = collect_unique_roots(raw_roots);
    if entries.is_empty() {
        return Ok(Vec::new());
    }

    let resolver = Arc::new(resolver);
    let (tx, rx) = std::sync::mpsc::channel::<CanonWorkerEvent>();
    let mut results: Vec<Option<Vec<PathBuf>>> = vec![None; entries.len()];
    let mut state = CanonSpawnState {
        entries: &entries,
        resolver: &resolver,
        tx_opt: Some(tx),
        next_idx: 0,
        pending: HashMap::new(),
        per_root_timeout,
        aggregate_deadline,
        aggregate_timeout,
    };

    loop {
        state.spawn_ready();
        let drained = drain_canon_events(&rx, &entries, &mut state.pending, &mut results)?;

        if state.has_more()
            && (state.pending.is_empty()
                || (drained.released_slots > 0 && Instant::now() < aggregate_deadline))
        {
            continue;
        }
        if state.pending.is_empty() {
            break;
        }

        let expired_any = expire_canon_deadlines(
            &entries,
            &mut state.pending,
            Instant::now(),
            per_root_timeout,
            aggregate_deadline,
            aggregate_timeout,
        );
        if expired_any && state.has_more() && Instant::now() < aggregate_deadline {
            continue;
        }
        if state.pending.is_empty() {
            drain_canon_events(&rx, &entries, &mut state.pending, &mut results)?;
            if state.has_more() {
                continue;
            }
            break;
        }

        let earliest = state
            .pending
            .values()
            .copied()
            .min()
            .unwrap_or(aggregate_deadline)
            .min(aggregate_deadline);
        let wait = earliest.saturating_duration_since(Instant::now());
        match rx.recv_timeout(wait) {
            Ok(event) => {
                handle_canon_worker_event(event, &entries, &mut state.pending, &mut results, None)?;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(canon_disconnected_err(state.pending.len()));
            }
        }
    }

    Ok(dedup_canon_results(results))
}

/// Canonicalize `raw_roots` concurrently using `per_root_timeout` together with
/// [`AGGREGATE_CANONICALIZE_TIMEOUT`]. Returns `Err(...)` if a helper thread panics
/// or disconnects unexpectedly.
pub fn canonicalize_roots_with_per_root_timeout<F>(
    raw_roots: &[String],
    per_root_timeout: Duration,
    resolver: F,
) -> Result<Vec<PathBuf>, String>
where
    F: Fn(&[String]) -> Vec<PathBuf> + Send + Sync + 'static,
{
    canonicalize_roots_with_timeouts(
        raw_roots,
        per_root_timeout,
        AGGREGATE_CANONICALIZE_TIMEOUT,
        resolver,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    type DrainCaseOutput = (
        Result<CanonDrainStats, String>,
        HashMap<usize, Instant>,
        Vec<Option<Vec<PathBuf>>>,
    );

    fn run_drain_case(
        entries: &[String],
        pending_indices: &[usize],
        expired: Instant,
        event: CanonWorkerEvent,
    ) -> DrainCaseOutput {
        let (tx, rx) = std::sync::mpsc::channel();
        let mut pending: HashMap<usize, Instant> =
            pending_indices.iter().map(|&idx| (idx, expired)).collect();
        let mut results: Vec<Option<Vec<PathBuf>>> = vec![None; entries.len()];
        tx.send(event).unwrap();
        drop(tx);
        let res = drain_canon_events(&rx, entries, &mut pending, &mut results);
        (res, pending, results)
    }

    #[test]
    fn drain_canon_events_preserves_ok_at_deadline_and_fails_on_panic() {
        let entries = vec!["root-a".to_owned(), "root-b".to_owned()];
        let expired = Instant::now() - Duration::from_secs(1);

        // 1. Pre-queued Ok is collected before any expiration check runs.
        // Entry 1 is still pending when channel disconnects -> fail closed.
        let (res, _pending, results) = run_drain_case(
            &entries,
            &[0, 1],
            expired,
            CanonWorkerEvent::Ok {
                index: 0,
                resolved: vec![PathBuf::from("a")],
            },
        );
        assert!(res.unwrap_err().contains("exited unexpectedly"));
        assert_eq!(results[0], Some(vec![PathBuf::from("a")]));

        // 2. When all pending entries completed before Disconnect, drain returns Ok.
        let (res, pending, results) = run_drain_case(
            &entries,
            &[0],
            expired,
            CanonWorkerEvent::Ok {
                index: 0,
                resolved: vec![PathBuf::from("a")],
            },
        );
        let drained = res.unwrap();
        assert_eq!(drained.accepted_pending, 1);
        assert_eq!(drained.released_slots, 1);
        assert!(pending.is_empty());
        assert_eq!(results[0], Some(vec![PathBuf::from("a")]));

        // 3. Pre-queued Ok for an already-timed-out entry is ignored for results
        //    but still counts its released thread slot.
        let (res, _pending, results) = run_drain_case(
            &entries,
            &[],
            expired,
            CanonWorkerEvent::Ok {
                index: 0,
                resolved: vec![PathBuf::from("late")],
            },
        );
        let drained = res.unwrap();
        assert_eq!(drained.accepted_pending, 0);
        assert_eq!(drained.released_slots, 1);
        assert_eq!(results[0], None);

        // 4. Pre-queued Panicked fails closed even if that index already timed out.
        let (res, _pending, _results) = run_drain_case(
            &entries,
            &[],
            expired,
            CanonWorkerEvent::Panicked { index: 1 },
        );
        let err = res.unwrap_err();
        assert!(err.contains("panicked"));
        assert!(err.contains("root-b"));
    }
}
