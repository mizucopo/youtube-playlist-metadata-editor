use std::sync::Mutex;

use tokio::sync::oneshot;

const CANCELLED: &str = "Google への接続をキャンセルしました。";

enum Phase<T> {
    Idle,
    Registered,
    Connecting { _cancel: oneshot::Sender<()> },
    Ready(T),
}

struct Attempt<T> {
    id: u32,
    phase: Phase<T>,
}

// Independent of the active Google session. Never hold this lock across an await.
pub(crate) struct ConnectionAttempts<T>(Mutex<Attempt<T>>);

impl<T> Default for ConnectionAttempts<T> {
    fn default() -> Self {
        Self(Mutex::new(Attempt {
            id: 0,
            phase: Phase::Idle,
        }))
    }
}

impl<T> ConnectionAttempts<T> {
    pub(crate) fn begin(&self) -> u32 {
        let mut current = self.0.lock().unwrap();
        current.id = current.id.wrapping_add(1);
        // Dropping the previous sender also interrupts a superseded request.
        current.phase = Phase::Registered;
        current.id
    }

    pub(crate) fn cancel(&self, id: u32) {
        let mut current = self.0.lock().unwrap();
        if current.id == id {
            current.phase = Phase::Idle;
        }
    }

    pub(crate) async fn prepare(
        &self,
        id: u32,
        connect: impl Future<Output = Result<T, String>>,
    ) -> Result<(), String> {
        let (cancel, cancelled) = oneshot::channel();
        {
            let mut current = self.0.lock().unwrap();
            if current.id != id || !matches!(current.phase, Phase::Registered) {
                return Err(CANCELLED.into());
            }
            current.phase = Phase::Connecting { _cancel: cancel };
        }
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(CANCELLED.into()),
            result = connect => result,
        };
        // Cancellation may have raced the last poll of the network request.
        let mut current = self.0.lock().unwrap();
        if current.id != id || !matches!(current.phase, Phase::Connecting { .. }) {
            return Err(CANCELLED.into());
        }
        match result {
            Ok(value) => {
                current.phase = Phase::Ready(value);
                Ok(())
            }
            Err(error) => {
                current.phase = Phase::Idle;
                Err(error)
            }
        }
    }

    pub(crate) fn take_ready(&self, id: u32) -> Result<T, &'static str> {
        let mut current = self.0.lock().unwrap();
        if current.id == id
            && let Phase::Ready(value) = std::mem::replace(&mut current.phase, Phase::Idle)
        {
            return Ok(value);
        }
        Err(CANCELLED)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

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
