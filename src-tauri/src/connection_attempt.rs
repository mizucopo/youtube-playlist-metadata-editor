use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU32, Ordering},
    },
};

use tokio::sync::oneshot;

const CANCELLED: &str = "Google への接続をキャンセルしました。";

enum Phase<T> {
    Registered,
    Connecting(oneshot::Sender<()>),
    Ready(T),
}

// IPC registrations and cancellations can arrive out of order. Each command
// may only touch its own attempt, independently of the active Google session.
pub(crate) struct ConnectionAttempts<T> {
    next_id: AtomicU32,
    pending: Mutex<HashMap<u32, Phase<T>>>,
}

impl<T> Default for ConnectionAttempts<T> {
    fn default() -> Self {
        Self {
            next_id: AtomicU32::new(1),
            pending: Mutex::default(),
        }
    }
}

impl<T> ConnectionAttempts<T> {
    pub(crate) fn begin(&self) -> u32 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.pending.lock().unwrap().insert(id, Phase::Registered);
        id
    }

    pub(crate) fn cancel(&self, id: u32) {
        if let Some(Phase::Connecting(cancel)) = self.pending.lock().unwrap().remove(&id) {
            let _ = cancel.send(());
        }
    }

    pub(crate) async fn prepare(
        &self,
        id: u32,
        connect: impl Future<Output = Result<T, String>>,
    ) -> Result<(), String> {
        let (cancel, cancelled) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            let Some(phase @ Phase::Registered) = pending.get_mut(&id) else {
                return Err(CANCELLED.into());
            };
            *phase = Phase::Connecting(cancel);
        }
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(CANCELLED.into()),
            result = connect => result,
        };
        // Cancellation may have raced the last poll of the network request.
        let mut pending = self.pending.lock().unwrap();
        if !matches!(pending.remove(&id), Some(Phase::Connecting(_))) {
            return Err(CANCELLED.into());
        }
        pending.insert(id, Phase::Ready(result?));
        Ok(())
    }

    pub(crate) fn take_ready(&self, id: u32) -> Result<T, &'static str> {
        match self.pending.lock().unwrap().remove(&id) {
            Some(Phase::Ready(value)) => Ok(value),
            _ => Err(CANCELLED),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn late_registration_of_a_cancelled_attempt_does_not_interrupt_a_retry() {
        tauri::async_runtime::block_on(async {
            let attempts = ConnectionAttempts::default();
            let retry = attempts.begin();
            attempts
                .prepare(retry, async {
                    // The abandoned dialog's registration arrives after the retry started.
                    let late = attempts.begin();
                    attempts.cancel(late);
                    Ok("retry")
                })
                .await
                .unwrap();
            assert_eq!(attempts.take_ready(retry), Ok("retry"));
        });
    }

    #[test]
    fn cancelling_a_stalled_request_drops_its_future_and_allows_immediate_retry() {
        tauri::async_runtime::block_on(async {
            let attempts = ConnectionAttempts::default();
            let first = attempts.begin();
            let (respond, response) = oneshot::channel();
            let mut request =
                std::pin::pin!(attempts.prepare(first, async { Ok(response.await.unwrap()) }));
            tokio::select! {
                biased;
                _ = &mut request => panic!("request did not wait for a response"),
                _ = std::future::ready(()) => {}
            }
            attempts.cancel(first);
            let retry = attempts.begin();
            attempts.prepare(retry, async { Ok("new") }).await.unwrap();
            let result = tokio::time::timeout(Duration::from_secs(1), request)
                .await
                .unwrap();
            assert_eq!(result, Err(CANCELLED.into()));
            assert!(respond.send("late").is_err());
            attempts.cancel(first);
            assert!(attempts.take_ready(first).is_err());
            assert_eq!(attempts.take_ready(retry), Ok("new"));
            assert!(attempts.take_ready(retry).is_err());
        });
    }

    #[test]
    fn cancellation_wins_before_start_during_completion_and_after_success() {
        tauri::async_runtime::block_on(async {
            let attempts = ConnectionAttempts::default();
            let before = attempts.begin();
            attempts.cancel(before);
            assert!(
                attempts
                    .prepare(before, async { panic!("started after cancellation") })
                    .await
                    .is_err()
            );

            let during = attempts.begin();
            let result = attempts
                .prepare(during, async {
                    attempts.cancel(during);
                    Ok("late")
                })
                .await;
            assert_eq!(result, Err(CANCELLED.into()));
            assert!(attempts.take_ready(during).is_err());

            let ready = attempts.begin();
            attempts
                .prepare(ready, async { Ok("ready") })
                .await
                .unwrap();
            attempts.cancel(ready);
            assert!(attempts.take_ready(ready).is_err());
        });
    }
}
