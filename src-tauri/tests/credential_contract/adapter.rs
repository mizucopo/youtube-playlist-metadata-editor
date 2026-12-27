// Use the same grant encoding, keyring operations and file lock as the app.
// Only the OS backend and the contract's extra accounts are simulated.
#[path = "../../src/credential_store/grant.rs"]
mod grant;

use super::Platform;
use grant::{Credentials, GrantStore, StoredGrant};
#[cfg(not(target_os = "linux"))]
use keyring::credential::CredentialApi;
use keyring::{Entry, Error};
#[cfg(target_os = "linux")]
use keyring_core::{self as keyring, api::CredentialApi};
use std::{
    collections::HashMap,
    sync::{Arc, Barrier, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::async_runtime::block_on;

const LEGACY_SERVICE: &str = "io.github.mizucopo.youtube-playlist-metadata-editor";
type Key = (String, String, String);

#[derive(Default)]
struct Memory {
    items: HashMap<Key, Vec<u8>>,
    unavailable: bool,
    legacy_accesses: usize,
    gate: Option<Arc<ReadGate>>,
}

#[derive(Default)]
struct ReadGate {
    reads: Mutex<usize>,
    ready: Condvar,
}

impl ReadGate {
    fn after_snapshot(&self) {
        // Without the product lock, both writers must first see stale data.
        // With the lock the first owner must be allowed to finish.
        let mut reads = self.reads.lock().unwrap();
        *reads += 1;
        self.ready.notify_all();
        drop(
            self.ready
                .wait_timeout_while(reads, Duration::from_millis(250), |n| *n < 2)
                .unwrap(),
        );
    }
}

struct FakeEntry {
    memory: Arc<Mutex<Memory>>,
    key: Key,
    platform: Platform,
}

impl CredentialApi for FakeEntry {
    fn set_secret(&self, bytes: &[u8]) -> keyring::Result<()> {
        if self.platform == Platform::Windows && bytes.len() > 2560 {
            return Err(Error::TooLong("grant".into(), 2560));
        }
        self.memory
            .lock()
            .unwrap()
            .items
            .insert(self.key.clone(), bytes.to_vec());
        Ok(())
    }

    fn get_secret(&self) -> keyring::Result<Vec<u8>> {
        let state = self.memory.lock().unwrap();
        let snapshot = state.items.get(&self.key).cloned();
        let gate = state.gate.clone();
        drop(state);
        if let Some(gate) = gate {
            gate.after_snapshot();
        }
        snapshot.ok_or(Error::NoEntry)
    }

    fn delete_credential(&self) -> keyring::Result<()> {
        self.memory
            .lock()
            .unwrap()
            .items
            .remove(&self.key)
            .map(|_| ())
            .ok_or(Error::NoEntry)
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    #[cfg(target_os = "linux")]
    fn get_credential(&self) -> keyring::Result<Option<Arc<keyring::Credential>>> {
        Ok(None)
    }

    #[cfg(target_os = "linux")]
    fn get_specifiers(&self) -> Option<(String, String)> {
        Some((self.key.1.clone(), self.key.2.clone()))
    }
}

#[derive(Clone)]
pub struct Harness {
    memory: Arc<Mutex<Memory>>,
    platform: Platform,
    scope: String,
    fallback_uses: usize,
}

impl Harness {
    pub fn new(platform: Platform) -> Self {
        Self {
            memory: Arc::default(),
            platform,
            scope: "production".into(),
            fallback_uses: 0,
        }
    }

    fn store(
        &self,
        field: &str,
    ) -> GrantStore<impl FnOnce(&str, &str) -> keyring::Result<Entry> + Send + 'static> {
        let memory = self.memory.clone();
        let scope = self.scope.clone();
        let platform = self.platform;
        // Google has one grant on every OS. Only the Windows fixture needs
        // a second independent grant to model two distinct purposes.
        let second = platform == Platform::Windows && field == "provider-b";
        GrantStore(move |service: &str, account: &str| {
            let mut state = memory.lock().unwrap();
            if service == LEGACY_SERVICE {
                state.legacy_accesses += 1;
            }
            if state.unavailable {
                return Err(Error::NoStorageAccess("locked".into()));
            }
            drop(state);
            let account = if second {
                format!("{account}-fixture-b")
            } else {
                account.to_owned()
            };
            let credential = FakeEntry {
                memory,
                platform,
                key: (scope, service.to_owned(), account),
            };
            #[cfg(target_os = "linux")]
            let credential = Arc::new(credential);
            #[cfg(not(target_os = "linux"))]
            let credential = Box::new(credential);
            Ok(Entry::new_with_credential(credential))
        })
    }

    // A grouped grant already contains two independently observable secrets.
    // Empty strings denote missing fields only in these synthetic grants.
    fn component<'a>(grant: &'a mut StoredGrant, field: &str) -> &'a mut String {
        match field {
            "provider-a" => &mut grant.credentials.client_secret,
            "provider-b" => &mut grant.refresh_token,
            _ => panic!("unknown credential field"),
        }
    }

    pub fn set(&mut self, field: &str, value: Option<&str>) -> Result<(), ()> {
        let mut grant = block_on(self.store(field).load())
            .map_err(|_| ())?
            .unwrap_or_else(|| StoredGrant {
                credentials: Credentials {
                    client_id: "test-client".into(),
                    client_secret: String::new(),
                },
                refresh_token: String::new(),
            });
        *Self::component(&mut grant, field) = value.unwrap_or_default().into();
        if grant.credentials.client_secret.is_empty() && grant.refresh_token.is_empty() {
            block_on(self.store(field).clear()).map_err(|_| ())
        } else {
            block_on(self.store(field).save(&grant)).map_err(|_| ())
        }
    }

    pub fn get(&self, field: &str) -> Result<Option<String>, ()> {
        Ok(block_on(self.store(field).load())
            .map_err(|_| ())?
            .map(|mut grant| std::mem::take(Self::component(&mut grant, field)))
            .filter(|secret| !secret.is_empty()))
    }

    pub fn race_new_version_updates(&mut self) -> Result<(), ()> {
        let directory =
            std::env::temp_dir().join(format!("youtube-contract-{}", rand::random::<u64>()));
        self.memory.lock().unwrap().gate = Some(Arc::default());
        let start = Barrier::new(2);
        let update = |mut instance: Self, field, value| {
            start.wait();
            // The app refuses a second owner. Simulate its retry once the
            // other instance has saved its grant and exited.
            let deadline = Instant::now() + Duration::from_secs(5);
            let _owner = loop {
                match block_on(grant::lock(directory.clone())) {
                    Ok(file) => break file,
                    Err(grant::STORAGE_ERROR) => return Err(()),
                    Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
                    Err(_) => return Err(()),
                }
            };
            instance.set(field, Some(value))
        };
        let result = thread::scope(|workers| {
            let a = workers.spawn(|| update(self.clone(), "provider-a", "new-a"));
            let b = workers.spawn(|| update(self.clone(), "provider-b", "new-b"));
            a.join().unwrap().and(b.join().unwrap())
        });
        self.memory.lock().unwrap().gate = None;
        std::fs::remove_dir_all(directory).unwrap();
        result
    }

    pub fn select_scope(&mut self, scope: &str) {
        self.scope = scope.into();
    }

    pub fn restart(&mut self) {
        // Restore only the persistent state; never refresh tokens over HTTP.
        for field in ["provider-a", "provider-b"] {
            block_on(self.store(field).load()).unwrap();
        }
    }

    pub fn item_count(&self) -> usize {
        self.memory.lock().unwrap().items.len()
    }

    fn legacy_key(&self) -> Key {
        (
            self.scope.clone(),
            LEGACY_SERVICE.into(),
            "google-oauth".into(),
        )
    }

    pub fn new_with_legacy_only(platform: Platform, field: &str, value: &str) -> Self {
        let mut harness = Self::new(platform);
        let mut grant = StoredGrant {
            credentials: Credentials {
                client_id: "old-client".into(),
                client_secret: "old-secret".into(),
            },
            refresh_token: "old-token".into(),
        };
        *Self::component(&mut grant, field) = value.into();
        harness
            .memory
            .lock()
            .unwrap()
            .items
            .insert(harness.legacy_key(), serde_json::to_vec(&grant).unwrap());
        harness.restart();
        harness
    }

    pub fn legacy_only_value(&self, field: &str) -> Option<String> {
        self.memory
            .lock()
            .unwrap()
            .items
            .get(&self.legacy_key())
            .map(|raw| {
                let mut grant = serde_json::from_slice(raw).unwrap();
                std::mem::take(Self::component(&mut grant, field))
            })
    }

    pub fn legacy_accesses(&self) -> usize {
        self.memory.lock().unwrap().legacy_accesses
    }

    // No UI control edits a stored grant; only disconnect explicitly clears it.
    pub fn set_visible(&mut self, _field: &str, _visible: bool) {}
    pub fn set_selected(&mut self, _field: &str, _selected: bool) {}
    pub fn set_enabled(&mut self, _field: &str, _enabled: bool) {}

    pub fn resolve_for_operation(&mut self, field: &str, fallback: &str) -> Result<String, ()> {
        Ok(self.get(field)?.unwrap_or_else(|| {
            self.fallback_uses += 1;
            fallback.into()
        }))
    }

    pub fn fallback_uses(&self) -> usize {
        self.fallback_uses
    }

    pub fn run_local_operation(&self) -> Result<(), ()> {
        // Parse the app's OAuth client input without contacting Google.
        serde_json::from_str::<Credentials>(r#"{"client_id":"client","client_secret":"test"}"#)
            .map(|_| ())
            .map_err(|_| ())
    }

    pub fn set_unavailable(&mut self, unavailable: bool) {
        self.memory.lock().unwrap().unavailable = unavailable;
    }
}

#[test]
fn google_grant_uses_tauri_identifier_and_preserves_wire_format() {
    for platform in [Platform::Macos, Platform::Windows, Platform::Linux] {
        check_google_grant(platform);
    }
}

fn check_google_grant(platform: Platform) {
    let mut harness = Harness::new(platform);
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let service = config["identifier"].as_str().unwrap();
    let key = ("production".into(), service.into(), "google-oauth".into());
    let original =
        br#"{"credentials":{"client_id":"client","client_secret":"secret"},"refresh_token":"old"}"#;
    harness
        .memory
        .lock()
        .unwrap()
        .items
        .insert(key.clone(), original.to_vec());
    assert_eq!(
        harness.get("provider-a").unwrap().as_deref(),
        Some("secret")
    );
    // Unlike the contract's two-account Windows fixture, Google uses one grant.
    let mut grant = block_on(harness.store("provider-a").load())
        .unwrap()
        .unwrap();
    assert_eq!(grant.refresh_token, "old");
    grant.refresh_token = "rotated".into();
    block_on(harness.store("provider-a").save(&grant)).unwrap();
    harness.restart();
    assert_eq!(harness.item_count(), 1);
    assert_eq!(harness.memory.lock().unwrap().items[&key],
        br#"{"credentials":{"client_id":"client","client_secret":"secret"},"refresh_token":"rotated"}"#);
    block_on(harness.store("provider-a").clear()).unwrap();
    assert_eq!(harness.item_count(), 0);
}
