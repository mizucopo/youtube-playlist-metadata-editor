#[cfg(target_os = "linux")]
mod appimage;
mod connection_attempt;
mod credential_store;
mod oauth;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod update_commands;
pub mod update_policy;
mod youtube;

use std::{fs::File, sync::Arc, time::Duration};

use connection_attempt::ConnectionAttempts;
use oauth::{Credentials, Session, TokenError};
use reqwest::Client;
use serde::Serialize;
use tauri::{Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;
use update_policy::UpdateGate;
use youtube::{ApiError, ApplyResult, Channel, Metadata, Playlist, PlaylistChoice, VideoDetails};

struct Connection {
    session: Session,
    channel: Option<Arc<Channel>>,
}

struct AppState {
    client: Client,
    google: Mutex<GoogleState>,
    attempts: ConnectionAttempts<(Session, Channel)>,
}

#[derive(Default)]
struct GoogleState {
    // One process owns the shared OS credential entry until it exits.
    credential_lock: Option<File>,
    connection: Option<Connection>,
}

impl GoogleState {
    async fn claim_credentials(&mut self, app: &tauri::AppHandle) -> Result<(), &'static str> {
        if self.credential_lock.is_none() {
            let directory = app
                .path()
                .app_local_data_dir()
                .map_err(|_| credential_store::STORAGE_ERROR)?;
            self.credential_lock = Some(credential_store::lock(directory).await?);
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum GoogleConnection {
    Connected { channel: Channel },
    Disconnected,
    Reauthorize { message: Option<&'static str> },
    Retry { message: Option<&'static str> },
}

async fn clear_connection(connection: &mut Option<Connection>) -> Result<(), &'static str> {
    *connection = None;
    credential_store::clear().await
}

async fn reauthorize(connection: &mut Option<Connection>) -> GoogleConnection {
    GoogleConnection::Reauthorize {
        message: clear_connection(connection).await.err(),
    }
}

#[tauri::command]
async fn restore_google(
    gate: State<'_, UpdateGate>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<GoogleConnection, String> {
    let _work = gate.begin_work()?;
    let mut google = state.google.lock().await;
    if let Err(message) = google.claim_credentials(&app).await {
        return Ok(GoogleConnection::Retry {
            message: Some(message),
        });
    }
    Ok(restore_connection(&state.client, &mut google.connection).await)
}

async fn restore_connection(
    client: &Client,
    connection: &mut Option<Connection>,
) -> GoogleConnection {
    if connection.is_none() {
        let grant = match credential_store::load().await {
            Ok(Some(grant)) => grant,
            Ok(None) => return GoogleConnection::Disconnected,
            Err(message) => {
                return GoogleConnection::Retry {
                    message: Some(message),
                };
            }
        };
        let session = match Session::restore(client, grant).await {
            Ok(session) => session,
            Err(error) => return unrestored(connection, error).await,
        };
        *connection = Some(Connection {
            session,
            channel: None,
        });
    }

    let active = connection
        .as_mut()
        .expect("the restored session is present");
    if let Some(channel) = &active.channel {
        return GoogleConnection::Connected {
            channel: channel.as_ref().clone(),
        };
    }
    let token = match active.session.access_token(client).await {
        Ok(token) => token,
        Err(error) => return unrestored(connection, error).await,
    };
    let channel = match youtube::channel(client, token).await {
        Ok(channel) => channel,
        Err(error) => {
            if matches!(error, ApiError::Unauthorized) {
                active.session.invalidate_access_token();
            }
            return GoogleConnection::Retry { message: None };
        }
    };
    active.channel = Some(Arc::new(channel.clone()));
    GoogleConnection::Connected { channel }
}

async fn unrestored(connection: &mut Option<Connection>, error: TokenError) -> GoogleConnection {
    match error {
        TokenError::Reauthorize => reauthorize(connection).await,
        TokenError::Retry(_) => GoogleConnection::Retry { message: None },
    }
}

#[tauri::command]
fn begin_google_connection(state: State<'_, AppState>) -> u32 {
    state.attempts.begin()
}

#[tauri::command]
fn cancel_google_connection(state: State<'_, AppState>, attempt_id: u32) {
    state.attempts.cancel(attempt_id);
}

const ALREADY_CONNECTED: &str = "接続中です。チャンネルを切り替えるには先に切断してください。";

#[tauri::command]
async fn connect_google(
    gate: State<'_, UpdateGate>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    attempt_id: u32,
    credentials: Credentials,
) -> Result<(), String> {
    let _work = gate.begin_work()?;
    state
        .attempts
        .prepare(attempt_id, async {
            {
                let mut google = state.google.lock().await;
                google.claim_credentials(&app).await?;
                if google.connection.is_some() {
                    return Err(ALREADY_CONNECTED.into());
                }
            }
            let session = oauth::authorize(&state.client, credentials, |url| {
                app.opener()
                    .open_url(url, None::<&str>)
                    .map_err(|_| "既定のブラウザーを開けませんでした。".into())
            })
            .await?;
            let channel = youtube::channel(&state.client, session.current_token())
                .await
                .map_err(|error| error.message().to_owned())?;
            Ok((session, channel))
        })
        .await
}

#[tauri::command]
async fn commit_google_connection(
    gate: State<'_, UpdateGate>,
    state: State<'_, AppState>,
    attempt_id: u32,
) -> Result<Channel, String> {
    let _work = gate.begin_work()?;
    let mut google = state.google.lock().await;
    let (mut session, channel) = state.attempts.take_ready(attempt_id)?;
    if google.connection.is_some() {
        return Err(ALREADY_CONNECTED.into());
    }
    session.persist().await?;
    google.connection = Some(Connection {
        session,
        channel: Some(Arc::new(channel.clone())),
    });
    Ok(channel)
}

#[tauri::command]
async fn disconnect_google(
    gate: State<'_, UpdateGate>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), OperationError> {
    let _work = gate.begin_work().map_err(OperationError::message)?;
    let mut google = state.google.lock().await;
    google
        .claim_credentials(&app)
        .await
        .map_err(OperationError::message)?;
    if let Some(active) = google.connection.as_ref() {
        active
            .session
            .grant
            .revoke(&state.client)
            .await
            .map_err(OperationError::message)?;
    } else if let Some(grant) = credential_store::load()
        .await
        .map_err(OperationError::message)?
    {
        grant
            .revoke(&state.client)
            .await
            .map_err(OperationError::message)?;
    }
    clear_connection(&mut google.connection)
        .await
        .map_err(|message| {
            OperationError::Connection(GoogleConnection::Reauthorize {
                message: Some(message),
            })
        })
}

#[tauri::command]
async fn list_owned_playlists(
    gate: State<'_, UpdateGate>,
    state: State<'_, AppState>,
) -> Result<Vec<PlaylistChoice>, OperationError> {
    let _work = gate.begin_work().map_err(OperationError::message)?;
    let (token, channel) = {
        let mut google = state.google.lock().await;
        youtube_access(&state.client, &mut google.connection).await?
    };
    match youtube::owned_playlists(&state.client, &token).await {
        Ok(playlists) => Ok(playlists),
        Err(ApiError::Unauthorized) => {
            let mut google = state.google.lock().await;
            // Disconnect can run during pagination. Only refresh the session that made this request.
            if let Some(active) = google.connection.as_ref()
                && active
                    .channel
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &channel))
                && active.session.current_token() == token
            {
                return Err(youtube_failure(
                    &state.client,
                    &mut google.connection,
                    ApiError::Unauthorized,
                )
                .await);
            }
            Err(OperationError::message(ApiError::Unauthorized.message()))
        }
        Err(error) => Err(OperationError::message(error.message())),
    }
}

#[tauri::command]
async fn confirm_playlist_deleted(
    gate: State<'_, UpdateGate>,
    state: State<'_, AppState>,
    channel_id: String,
    playlist_id: String,
) -> Result<bool, String> {
    let _work = gate.begin_work()?;
    // Background cleanup must never refresh or invalidate the user's session.
    let token = {
        let google = state.google.lock().await;
        let Some(Connection {
            session,
            channel: Some(channel),
        }) = &google.connection
        else {
            return Err("Google に接続してください。".into());
        };
        if channel.id != channel_id {
            return Err("接続中のチャンネルが変わりました。".into());
        }
        session.current_token().to_owned()
    };
    youtube::confirm_playlist_deleted(&state.client, &token, &playlist_id)
        .await
        .map_err(|error| error.message().to_owned())
}

#[tauri::command]
async fn load_playlist(
    gate: State<'_, UpdateGate>,
    state: State<'_, AppState>,
    playlist_id: String,
) -> Result<Playlist, OperationError> {
    let _work = gate.begin_work().map_err(OperationError::message)?;
    let mut google = state.google.lock().await;
    let (token, channel) = youtube_access(&state.client, &mut google.connection).await?;
    match youtube::playlist(&state.client, &token, &channel.id, playlist_id).await {
        Ok(playlist) => Ok(playlist),
        Err(error) => Err(youtube_failure(&state.client, &mut google.connection, error).await),
    }
}

#[tauri::command]
async fn open_video(
    gate: State<'_, UpdateGate>,
    app: tauri::AppHandle,
    video_id: String,
    studio: bool,
) -> Result<(), String> {
    let _work = gate.begin_work()?;
    let url = youtube::video_url(&video_id, studio)?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "既定のブラウザーを開けませんでした。".into())
}

#[tauri::command]
async fn refresh_video(
    gate: State<'_, UpdateGate>,
    state: State<'_, AppState>,
    video_id: String,
) -> Result<VideoDetails, OperationError> {
    let _work = gate.begin_work().map_err(OperationError::message)?;
    let mut google = state.google.lock().await;
    let (token, channel) = youtube_access(&state.client, &mut google.connection).await?;
    match youtube::refresh(&state.client, &token, &channel.id, &video_id).await {
        Ok(details) => Ok(details),
        Err(error) => Err(youtube_failure(&state.client, &mut google.connection, error).await),
    }
}

#[tauri::command]
async fn apply_video(
    gate: State<'_, UpdateGate>,
    state: State<'_, AppState>,
    video_id: String,
    expected: Metadata,
    draft: Metadata,
    individual: Option<bool>,
) -> Result<ApplyResult, OperationError> {
    let _work = gate.begin_work().map_err(OperationError::message)?;
    let mut google = state.google.lock().await;
    let (token, channel) = youtube_access(&state.client, &mut google.connection).await?;
    let result = youtube::apply(
        &state.client,
        &token,
        &channel.id,
        &video_id,
        &expected,
        &draft,
        individual.unwrap_or(false),
    )
    .await;
    match result {
        Ok(result) => Ok(result),
        Err(error) => Err(youtube_failure(&state.client, &mut google.connection, error).await),
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum OperationError {
    Message(String),
    Connection(GoogleConnection),
}

impl OperationError {
    fn message(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }
}

async fn youtube_access(
    client: &Client,
    connection: &mut Option<Connection>,
) -> Result<(String, Arc<Channel>), OperationError> {
    let Some(Connection {
        session,
        channel: Some(channel),
    }) = connection
    else {
        return Err(OperationError::message("Google に接続してください。"));
    };

    match session.access_token(client).await {
        Ok(token) => Ok((token.to_owned(), Arc::clone(channel))),
        Err(TokenError::Reauthorize) => {
            Err(OperationError::Connection(reauthorize(connection).await))
        }
        Err(TokenError::Retry(message)) => Err(OperationError::message(message)),
    }
}

async fn youtube_failure(
    client: &Client,
    connection: &mut Option<Connection>,
    error: ApiError,
) -> OperationError {
    if let ApiError::Unauthorized = error
        && let Some(active) = connection.as_mut()
    {
        active.session.invalidate_access_token();
        // Refresh credentials without replaying a request that may have tried to update a video.
        return match youtube_access(client, connection).await {
            Ok(_) => {
                OperationError::message("Google の認証を更新しました。もう一度操作してください。")
            }
            Err(error) => error,
        };
    }
    OperationError::message(error.message())
}

#[tauri::command]
async fn copy_text(
    gate: State<'_, UpdateGate>,
    app: tauri::AppHandle,
    text: String,
) -> Result<(), String> {
    let _work = gate.begin_work()?;
    app.clipboard()
        .write_text(text)
        .map_err(|_| "クリップボードにコピーできませんでした。".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let client = Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("failed to initialize the HTTP client");
    let builder = tauri::Builder::default().manage(UpdateGate::default());
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            client,
            google: Mutex::new(GoogleState::default()),
            attempts: ConnectionAttempts::default(),
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            update_commands::should_offer_update,
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            update_commands::skip_update,
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            update_commands::download_update,
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            update_commands::install_update,
            restore_google,
            begin_google_connection,
            cancel_google_connection,
            connect_google,
            commit_google_connection,
            disconnect_google,
            list_owned_playlists,
            confirm_playlist_deleted,
            load_playlist,
            open_video,
            refresh_video,
            apply_video,
            copy_text
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Tauri application");
}
