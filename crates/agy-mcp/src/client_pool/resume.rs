//! Private per-profile resume credential store and bounded closed-session tombstones.

use agy_protocol::{ProfileId, ResumeCredentialClaim, ResumedSessionInfo, SessionHandle};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tokio::sync::Mutex;
use tracing::debug;

/// Maximum number of recently closed `(ProfileId, SessionHandle)` tombstones retained
/// to prevent delayed claim/open responses from resurrecting dead credentials.
const MAX_CLOSED_SESSION_TOMBSTONES: usize = 1024;

/// Maximum number of recently closed `ProfileId` tombstones retained.
const MAX_CLOSED_PROFILE_TOMBSTONES: usize = 256;

#[derive(Default)]
pub(super) struct ResumeState {
    pub creds: HashMap<ProfileId, HashMap<SessionHandle, String>>,
    pub event_seq: u64,
    evicted_closed_seq: u64,
    evicted_profile_closed_seq: u64,
    profile_closed_seq: HashMap<ProfileId, u64>,
    profile_closed_order: VecDeque<(ProfileId, u64)>,
    closed_sessions: HashMap<(ProfileId, SessionHandle), u64>,
    closed_order: VecDeque<((ProfileId, SessionHandle), u64)>,
}

impl ResumeState {
    pub(super) fn record_session_closed(
        &mut self,
        profile_id: &ProfileId,
        session: &SessionHandle,
    ) {
        self.event_seq = self.event_seq.saturating_add(1);
        let seq = self.event_seq;
        if let Some(map) = self.creds.get_mut(profile_id) {
            map.remove(session);
            if map.is_empty() {
                self.creds.remove(profile_id);
            }
        }
        let key = (profile_id.clone(), session.clone());
        self.closed_sessions.insert(key.clone(), seq);
        self.closed_order.push_back((key, seq));
        while self.closed_order.len() > MAX_CLOSED_SESSION_TOMBSTONES {
            if let Some((old_key, old_seq)) = self.closed_order.pop_front()
                && self.closed_sessions.get(&old_key) == Some(&old_seq)
            {
                self.closed_sessions.remove(&old_key);
                self.evicted_closed_seq = self.evicted_closed_seq.max(old_seq);
            }
        }
    }

    pub(super) fn record_profile_closed(&mut self, profile_id: &ProfileId) {
        self.event_seq = self.event_seq.saturating_add(1);
        let seq = self.event_seq;
        self.creds.remove(profile_id);
        self.profile_closed_seq.insert(profile_id.clone(), seq);
        self.profile_closed_order
            .push_back((profile_id.clone(), seq));
        while self.profile_closed_order.len() > MAX_CLOSED_PROFILE_TOMBSTONES {
            if let Some((old_profile, old_seq)) = self.profile_closed_order.pop_front()
                && self.profile_closed_seq.get(&old_profile) == Some(&old_seq)
            {
                self.profile_closed_seq.remove(&old_profile);
                self.evicted_profile_closed_seq = self.evicted_profile_closed_seq.max(old_seq);
            }
        }
    }

    pub(super) fn is_closed_since(
        &self,
        profile_id: &ProfileId,
        session: &SessionHandle,
        start_seq: u64,
    ) -> bool {
        if self.evicted_closed_seq > start_seq || self.evicted_profile_closed_seq > start_seq {
            return true;
        }
        if self
            .profile_closed_seq
            .get(profile_id)
            .is_some_and(|&seq| seq > start_seq)
        {
            return true;
        }
        self.closed_sessions
            .get(&(profile_id.clone(), session.clone()))
            .is_some_and(|&seq| seq > start_seq)
    }
}

pub(super) type ResumeStore = Arc<Mutex<ResumeState>>;

pub(super) async fn apply_resumed_credentials(
    resume_store: &ResumeStore,
    profile_id: &ProfileId,
    sent_claims: &[ResumeCredentialClaim],
    resumed: &[ResumedSessionInfo],
    handshake_start_seq: u64,
) {
    if sent_claims.is_empty() && resumed.is_empty() {
        return;
    }
    let mut store = resume_store.lock().await;
    let allowed_resumed: Vec<&ResumedSessionInfo> = resumed
        .iter()
        .filter(|info| {
            let closed = store.is_closed_since(profile_id, &info.session, handshake_start_seq);
            if closed {
                debug!(
                    profile = %profile_id,
                    session = %info.session,
                    "ignoring rotated credential from handshake for session closed mid-handshake"
                );
            }
            !closed
        })
        .collect();
    let entry = store.creds.entry(profile_id.clone()).or_default();
    // Compare-and-remove: only drop a presented claim if the stored credential still matches
    // the exact value that was presented (never overwrite a newer concurrent rotation).
    for claim in sent_claims {
        let matches_current = entry
            .get(&claim.session)
            .is_some_and(|stored| stored == &claim.resume_credential);
        if matches_current {
            entry.remove(&claim.session);
        }
    }
    // Install rotated credentials only for sessions that were not closed mid-handshake.
    for info in allowed_resumed {
        entry.insert(info.session.clone(), info.resume_credential.clone());
    }
    if entry.is_empty() {
        store.creds.remove(profile_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agy_protocol::LeaseGeneration;

    #[tokio::test]
    async fn apply_resumed_credentials_skips_session_closed_mid_handshake() {
        let profile = ProfileId::new("prof_hs").unwrap();
        let kept_sess = SessionHandle::new("sess_keep").unwrap();
        let closed_sess = SessionHandle::new("sess_closed").unwrap();
        let old_kept = "1".repeat(64);
        let new_kept = "2".repeat(64);
        let old_closed = "3".repeat(64);
        let new_closed = "4".repeat(64);

        let store = Arc::new(Mutex::new(ResumeState::default()));
        {
            let mut guard = store.lock().await;
            let map = guard.creds.entry(profile.clone()).or_default();
            map.insert(kept_sess.clone(), old_kept.clone());
            map.insert(closed_sess.clone(), old_closed.clone());
        }

        let handshake_start_seq = store.lock().await.event_seq;
        // Close `closed_sess` while handshake is in flight.
        store
            .lock()
            .await
            .record_session_closed(&profile, &closed_sess);

        let sent_claims = vec![
            ResumeCredentialClaim {
                session: kept_sess.clone(),
                resume_credential: old_kept,
            },
            ResumeCredentialClaim {
                session: closed_sess.clone(),
                resume_credential: old_closed,
            },
        ];
        let resumed = vec![
            ResumedSessionInfo {
                session: kept_sess.clone(),
                lease_generation: LeaseGeneration::from_u64(2),
                resume_credential: new_kept.clone(),
            },
            ResumedSessionInfo {
                session: closed_sess.clone(),
                lease_generation: LeaseGeneration::from_u64(2),
                resume_credential: new_closed,
            },
        ];

        apply_resumed_credentials(
            &store,
            &profile,
            &sent_claims,
            &resumed,
            handshake_start_seq,
        )
        .await;

        let guard = store.lock().await;
        let map = guard
            .creds
            .get(&profile)
            .expect("profile entry should remain");
        assert_eq!(map.get(&kept_sess), Some(&new_kept));
        assert!(
            !map.contains_key(&closed_sess),
            "credential for session closed mid-handshake must not be reinstalled"
        );
    }

    #[test]
    fn resume_state_bounds_profile_closed_tombstones_with_watermark() {
        let mut state = ResumeState::default();
        let target_profile = ProfileId::new("prof_0").unwrap();
        let sess = SessionHandle::new("sess_0").unwrap();
        let start_seq = state.event_seq;

        state.record_profile_closed(&target_profile);
        for i in 1..=(MAX_CLOSED_PROFILE_TOMBSTONES + 10) {
            let p = ProfileId::new(format!("prof_{i}")).unwrap();
            state.record_profile_closed(&p);
        }

        assert!(state.profile_closed_seq.len() <= MAX_CLOSED_PROFILE_TOMBSTONES);
        assert!(state.evicted_profile_closed_seq > start_seq);
        assert!(state.is_closed_since(&target_profile, &sess, start_seq));
    }
}
