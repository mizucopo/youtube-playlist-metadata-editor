mod grant;

use grant::GrantStore;
pub(crate) use grant::{Credentials, STORAGE_ERROR, StoredGrant, lock};
use keyring::Entry;

pub(crate) async fn load() -> Result<Option<StoredGrant>, &'static str> {
    GrantStore(Entry::new).load().await
}

pub(crate) async fn save(grant: &StoredGrant) -> Result<(), &'static str> {
    GrantStore(Entry::new).save(grant).await
}

pub(crate) async fn clear() -> Result<(), &'static str> {
    GrantStore(Entry::new).clear().await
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
