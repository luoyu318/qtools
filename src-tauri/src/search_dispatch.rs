//! One active search and one replaceable pending file query.
//!
//! The generation is cheap to poll while the SDK owns its mutex. Publication
//! and invalidation share the state lock, so an obsolete query cannot publish
//! results or replace the executable file batch after a newer query begins.

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex, MutexGuard,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SearchTicket {
    pub session_id: u64,
    pub request_id: u64,
    pub generation: u64,
}

pub struct SearchDispatch<T> {
    state: Mutex<State<T>>,
    generation: AtomicU64,
}

struct State<T> {
    issued_session: u64,
    session_id: u64,
    highest_request: u64,
    current: Option<SearchTicket>,
    pending: Option<(SearchTicket, T)>,
    worker_running: bool,
}

impl<T> Default for SearchDispatch<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> SearchDispatch<T> {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State {
                issued_session: 0,
                session_id: 0,
                highest_request: 0,
                current: None,
                pending: None,
                worker_running: false,
            }),
            generation: AtomicU64::new(0),
        }
    }

    fn state(&self) -> MutexGuard<'_, State<T>> {
        // No user operation mutates dispatch state inside a publication
        // callback. Its unwind cannot invalidate these bookkeeping fields.
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn start_session(&self) -> u64 {
        let mut state = self.state();
        // Allocation alone must not invalidate a live UI: an unmounted older
        // component's initialization command can arrive after a newer mount.
        // Only its first search/cancel activates an allocated session.
        state.issued_session = state.issued_session.wrapping_add(1).max(1);
        state.issued_session
    }

    fn activate(&self, state: &mut State<T>, session_id: u64) -> bool {
        if session_id == 0 || session_id > state.issued_session || session_id < state.session_id {
            return false;
        }
        if session_id != state.session_id {
            state.session_id = session_id;
            state.highest_request = 0;
            self.invalidate(state);
        }
        true
    }

    pub fn begin(&self, session_id: u64, request_id: u64) -> Option<SearchTicket> {
        let mut state = self.state();
        if !self.activate(&mut state, session_id) || request_id <= state.highest_request {
            return None;
        }
        state.highest_request = request_id;
        state.pending = None;
        let ticket = SearchTicket {
            session_id,
            request_id,
            generation: self.generation.fetch_add(1, Ordering::AcqRel) + 1,
        };
        state.current = Some(ticket);
        Some(ticket)
    }

    pub fn cancel(&self, session_id: u64, request_id: u64) {
        let mut state = self.state();
        if !self.activate(&mut state, session_id) {
            return;
        }
        // Fence a search command even if its cancellation reached Rust first.
        state.highest_request = state.highest_request.max(request_id);
        if state
            .current
            .is_some_and(|ticket| ticket.request_id <= request_id)
        {
            self.invalidate(&mut state);
        }
    }

    pub fn cancel_current(&self) {
        self.invalidate(&mut self.state());
    }

    fn invalidate(&self, state: &mut State<T>) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        state.current = None;
        state.pending = None;
    }

    pub fn is_current(&self, ticket: SearchTicket) -> bool {
        self.generation.load(Ordering::Acquire) == ticket.generation
    }

    /// Returns true only when the caller must start the single drain worker.
    pub fn enqueue(&self, ticket: SearchTicket, payload: T) -> bool {
        let mut state = self.state();
        if state.current != Some(ticket) {
            return false;
        }
        state.pending = Some((ticket, payload));
        if state.worker_running {
            false
        } else {
            state.worker_running = true;
            true
        }
    }

    pub fn take_next(&self) -> Option<(SearchTicket, T)> {
        self.state().pending.take()
    }

    /// Call only after dropping the SDK session and its reply window. A query
    /// queued during teardown continues on this worker instead of creating a
    /// second window or leaving a request without an owner.
    pub fn finish_or_continue(&self) -> bool {
        let mut state = self.state();
        if state.pending.is_some() {
            true
        } else {
            state.worker_running = false;
            false
        }
    }

    /// The callback must not reenter this dispatch or wait for SDK work.
    pub fn commit<R>(&self, ticket: SearchTicket, publish: impl FnOnce() -> R) -> Option<R> {
        let state = self.state();
        (state.current == Some(ticket)).then(publish)
    }

    /// Resolve a displayed file under the same fence used to publish it.
    pub fn with_current<R>(
        &self,
        session_id: u64,
        request_id: u64,
        resolve: impl FnOnce(SearchTicket) -> R,
    ) -> Option<R> {
        let state = self.state();
        let ticket = state.current?;
        (ticket.session_id == session_id && ticket.request_id == request_id)
            .then(|| resolve(ticket))
    }
}

#[cfg(test)]
mod tests {
    use super::SearchDispatch;
    use std::sync::{mpsc, Arc, Barrier};

    #[test]
    fn only_the_latest_pending_request_is_retained() {
        let dispatch = SearchDispatch::new();
        let session = dispatch.start_session();
        let first = dispatch.begin(session, 1).unwrap();
        assert!(dispatch.enqueue(first, 1));
        assert_eq!(dispatch.take_next(), Some((first, 1)));
        for request in 2..=10_000 {
            let ticket = dispatch.begin(session, request).unwrap();
            assert!(!dispatch.enqueue(ticket, request));
        }
        assert!(!dispatch.is_current(first));
        let (ticket, value) = dispatch.take_next().unwrap();
        assert_eq!(ticket.request_id, 10_000);
        assert_eq!(value, 10_000);
        assert!(dispatch.take_next().is_none());
        assert!(!dispatch.finish_or_continue());
    }

    #[test]
    fn a_late_old_command_cannot_undo_a_newer_request_or_its_cancel() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let current = dispatch.begin(session, 3).unwrap();
        assert!(dispatch.begin(session, 2).is_none());
        dispatch.cancel(session, 2);
        assert!(dispatch.is_current(current));
        dispatch.cancel(session, 5);
        assert!(!dispatch.is_current(current));
        assert!(dispatch.begin(session, 5).is_none());
        assert!(dispatch.begin(session, 4).is_none());
        assert!(dispatch.begin(session, 6).is_some());
    }

    #[test]
    fn remount_gets_a_new_session_and_rejects_the_old_session() {
        let dispatch = SearchDispatch::<()>::new();
        let old_session = dispatch.start_session();
        let old = dispatch.begin(old_session, 100).unwrap();
        let new_session = dispatch.start_session();
        let new = dispatch.begin(new_session, 1).unwrap();
        dispatch.cancel(old_session, 1000);
        assert!(dispatch.begin(old_session, 1001).is_none());
        assert!(!dispatch.is_current(old));
        assert!(dispatch.is_current(new));
    }

    #[test]
    fn unused_late_session_initialization_does_not_invalidate_the_visible_ui() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let ticket = dispatch.begin(session, 1).unwrap();
        let unused = dispatch.start_session();
        assert!(unused > session);
        assert!(dispatch.is_current(ticket));
        assert_eq!(
            dispatch.with_current(session, 1, |_| "visible"),
            Some("visible")
        );
        assert!(dispatch.begin(unused + 1, 1).is_none());
        dispatch.cancel(unused + 1, 1);
        assert!(dispatch.is_current(ticket));
    }

    #[test]
    fn cancellation_before_the_first_command_activates_and_fences_a_new_session() {
        let dispatch = SearchDispatch::<()>::new();
        let previous = dispatch.start_session();
        let old = dispatch.begin(previous, 5).unwrap();
        let session = dispatch.start_session();
        dispatch.cancel(session, 2);
        assert!(!dispatch.is_current(old));
        assert!(dispatch.begin(session, 2).is_none());
        assert!(dispatch.begin(previous, 100).is_none());
        assert!(dispatch.begin(0, 100).is_none());
        let current = dispatch.begin(session, 3).unwrap();
        dispatch.cancel(previous, 100);
        assert!(dispatch.is_current(current));
    }

    #[test]
    fn cancellation_removes_pending_work_and_suppresses_publication_and_execution() {
        let dispatch = SearchDispatch::new();
        let session = dispatch.start_session();
        let ticket = dispatch.begin(session, 1).unwrap();
        assert!(dispatch.enqueue(ticket, "file"));
        dispatch.cancel(session, 1);
        assert!(dispatch.take_next().is_none());
        assert!(dispatch
            .commit(ticket, || panic!("obsolete publish"))
            .is_none());
        assert!(dispatch.with_current(session, 1, |_| ()).is_none());
        assert!(!dispatch.finish_or_continue());
    }

    #[test]
    fn work_enqueued_during_session_teardown_keeps_the_same_worker() {
        let dispatch = SearchDispatch::new();
        let session = dispatch.start_session();
        let first = dispatch.begin(session, 1).unwrap();
        assert!(dispatch.enqueue(first, 1));
        dispatch.take_next().unwrap();
        assert!(dispatch.take_next().is_none());
        let second = dispatch.begin(session, 2).unwrap();
        assert!(!dispatch.enqueue(second, 2));
        assert!(dispatch.finish_or_continue());
        assert_eq!(dispatch.take_next(), Some((second, 2)));
        assert!(!dispatch.finish_or_continue());
        let third = dispatch.begin(session, 3).unwrap();
        assert!(dispatch.enqueue(third, 3));
    }

    #[test]
    fn publication_and_new_request_are_serialized() {
        let dispatch = Arc::new(SearchDispatch::<()>::new());
        let session = dispatch.start_session();
        let ticket = dispatch.begin(session, 1).unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let (started_tx, started_rx) = mpsc::channel();
        let worker_dispatch = Arc::clone(&dispatch);
        let worker_barrier = Arc::clone(&barrier);
        let publisher = std::thread::spawn(move || {
            worker_dispatch.commit(ticket, || {
                started_tx.send(()).unwrap();
                worker_barrier.wait();
            })
        });
        started_rx.recv().unwrap();
        barrier.wait();
        let newer = dispatch.begin(session, 2).unwrap();
        assert_eq!(publisher.join().unwrap(), Some(()));
        assert!(dispatch.commit(ticket, || ()).is_none());
        assert!(dispatch.with_current(session, 1, |_| ()).is_none());
        assert_eq!(
            dispatch.with_current(session, 2, |current| current),
            Some(newer)
        );
    }
}
