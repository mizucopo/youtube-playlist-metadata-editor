mod grant;

use grant::GrantStore;
pub(crate) use grant::{Credentials, STORAGE_ERROR, StoredGrant, lock};

#[cfg(not(target_os = "linux"))]
fn entry(service: &str, account: &str) -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(service, account)
}

#[cfg(target_os = "linux")]
fn entry(service: &str, account: &str) -> keyring_core::Result<keyring_core::Entry> {
    use keyring_core::api::CredentialStoreApi;
    use std::collections::HashMap;
    use zbus_secret_service_keyring_store::Store;

    // Match keyring 3's lookup attributes and MIME type for the JSON grant.
    let modifiers = HashMap::from([("target", "default"), ("secret-content-type", "text/plain")]);
    Store::new()?.build(service, account, Some(&modifiers))
}

pub(crate) async fn load() -> Result<Option<StoredGrant>, &'static str> {
    GrantStore(entry).load().await
}

pub(crate) async fn save(grant: &StoredGrant) -> Result<(), &'static str> {
    GrantStore(entry).save(grant).await
}

pub(crate) async fn clear() -> Result<(), &'static str> {
    GrantStore(entry).clear().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn credential_lock_prevents_a_second_owner_and_is_released_on_drop() {
        tauri::async_runtime::block_on(async {
            let directory = std::env::temp_dir().join(format!(
                "youtube-playlist-metadata-editor-credential-lock-{}",
                rand::random::<u64>()
            ));
            let first = lock(directory.clone()).await.unwrap();
            assert!(lock(directory.clone()).await.is_err());
            drop(first);
            drop(lock(directory.clone()).await.unwrap());
            fs::remove_dir_all(directory).unwrap();
        });
    }
}
