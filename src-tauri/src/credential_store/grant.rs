use std::{
    fs::{self, File, TryLockError},
    path::PathBuf,
};

use keyring::{Entry, Error};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub(crate) struct Credentials {
    pub(crate) client_id: String,
    pub(crate) client_secret: String,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct StoredGrant {
    pub(crate) credentials: Credentials,
    pub(crate) refresh_token: String,
}

pub(crate) const STORAGE_ERROR: &str =
    "OS の資格情報ストアにアクセスできません。ロックを解除してから再試行してください。";

pub(crate) async fn lock(directory: PathBuf) -> Result<File, &'static str> {
    tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&directory).map_err(|_| STORAGE_ERROR)?;
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(directory.join("google-oauth.lock"))
            .map_err(|_| STORAGE_ERROR)?;
        file.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => {
                "別に起動したアプリが Google の接続を管理しています。そのアプリを終了して再試行してください。"
            }
            TryLockError::Error(_) => STORAGE_ERROR,
        })?;
        Ok(file)
    })
    .await
    .map_err(|_| STORAGE_ERROR)?
}

// Only entry creation depends on the OS. Tests can supply an isolated keyring backend.
pub(crate) struct GrantStore<F>(pub(crate) F);

impl<F> GrantStore<F>
where
    F: FnOnce(&str, &str) -> keyring::Result<Entry> + Send + 'static,
{
    async fn with_entry<T: Send + 'static>(
        self,
        operation: impl FnOnce(Entry) -> Result<T, Error> + Send + 'static,
    ) -> Result<T, &'static str> {
        if !cfg!(any(
            target_os = "macos",
            target_os = "windows",
            target_os = "linux"
        )) {
            return Err(STORAGE_ERROR);
        }
        // The native stores block and may prompt the user to unlock the keychain.
        tokio::task::spawn_blocking(move || {
            let entry = (self.0)(
                "io.github.mizucopo.youtube-playlist-metadata-editor",
                "google-oauth",
            )?;
            operation(entry)
        })
        .await
        .map_err(|_| STORAGE_ERROR)?
        .map_err(|_| STORAGE_ERROR)
    }

    pub(crate) async fn load(self) -> Result<Option<StoredGrant>, &'static str> {
        self.with_entry(|entry| optional(entry.get_secret()))
            .await?
            .map(|secret| serde_json::from_slice(&secret).map_err(|_| STORAGE_ERROR))
            .transpose()
    }

    pub(crate) async fn save(self, grant: &StoredGrant) -> Result<(), &'static str> {
        let secret = serde_json::to_vec(grant).map_err(|_| STORAGE_ERROR)?;
        self.with_entry(move |entry| entry.set_secret(&secret))
            .await
    }

    pub(crate) async fn clear(self) -> Result<(), &'static str> {
        self.with_entry(|entry| optional(entry.delete_credential()).map(|_| ()))
            .await
    }
}

fn optional<T>(result: Result<T, Error>) -> Result<Option<T>, Error> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_absent_entry_is_treated_as_disconnected() {
        assert!(optional::<Vec<u8>>(Err(Error::NoEntry)).unwrap().is_none());
        assert!(optional::<Vec<u8>>(Err(Error::NoStorageAccess("locked".into()))).is_err());
        assert!(optional::<Vec<u8>>(Err(Error::BadEncoding(vec![0xff]))).is_err());
    }
}
