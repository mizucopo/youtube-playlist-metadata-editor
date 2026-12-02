mod credential_store;
mod oauth;
mod youtube;

use std::time::Duration;

use oauth::{Credentials, Session, TokenError};
use reqwest::Client;
use serde::Serialize;
use tauri::State;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;
use youtube::{ApplyResult, Channel, Metadata, Playlist};

struct Connection {
    session: Session,
    channel: Option<Channel>,
}

struct AppState {
    client: Client,
    connection: Mutex<Option<Connection>>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum GoogleConnection {
    Connected { channel: Channel },
    Disconnected,
    Reauthorize,
    Retry,
}

async fn reauthorize(connection: &mut Option<Connection>) -> GoogleConnection {
    if credential_store::clear().await.is_err() {
        return GoogleConnection::Retry;
    }
    *connection = None;
    GoogleConnection::Reauthorize
}

#[tauri::command]
async fn restore_google(state: State<'_, AppState>) -> Result<GoogleConnection, String> {
    let mut connection = state.connection.lock().await;
    if connection.is_none() {
        let grant = match credential_store::load().await {
            Ok(Some(grant)) => grant,
            Ok(None) => return Ok(GoogleConnection::Disconnected),
            Err(_) => return Ok(GoogleConnection::Retry),
        };
        let session = match Session::restore(&state.client, grant).await {
            Ok(session) => session,
            Err(TokenError::Reauthorize) => return Ok(reauthorize(&mut connection).await),
            Err(TokenError::Retry(_)) => return Ok(GoogleConnection::Retry),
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
        return Ok(GoogleConnection::Connected {
            channel: channel.clone(),
        });
    }
    let token = match active.session.access_token(&state.client).await {
        Ok(token) => token,
        Err(TokenError::Reauthorize) => return Ok(reauthorize(&mut connection).await),
        Err(TokenError::Retry(_)) => return Ok(GoogleConnection::Retry),
    };
    let Ok(channel) = youtube::channel(&state.client, token).await else {
        return Ok(GoogleConnection::Retry);
    };
    active.channel = Some(channel.clone());
    Ok(GoogleConnection::Connected { channel })
}

#[tauri::command]
async fn connect_google(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    credentials: Credentials,
) -> Result<Channel, String> {
    let mut connection = state.connection.lock().await;
    if connection.is_some() {
        return Err("接続中です。チャンネルを切り替えるには先に切断してください。".into());
    }
    let mut session = oauth::authorize(&state.client, credentials, |url| {
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|_| "既定のブラウザーを開けませんでした。".into())
    })
    .await?;
    let channel = youtube::channel(&state.client, session.current_token())
        .await
        .map_err(|error| error.message().to_owned())?;
    session.persist().await?;
    *connection = Some(Connection {
        session,
        channel: Some(channel.clone()),
    });
    Ok(channel)
}

#[tauri::command]
async fn disconnect_google(state: State<'_, AppState>) -> Result<(), String> {
    let mut connection = state.connection.lock().await;
    if let Some(active) = connection.as_ref() {
        active.session.grant.revoke(&state.client).await?;
    } else if let Some(grant) = credential_store::load().await? {
        grant.revoke(&state.client).await?;
    }
    credential_store::clear().await?;
    *connection = None;
    Ok(())
}

#[tauri::command]
async fn load_playlist(state: State<'_, AppState>, url: String) -> Result<Playlist, String> {
    let mut connection = state.connection.lock().await;
    let (session, channel) = connected(&mut connection)?;
    let token = session
        .access_token(&state.client)
        .await
        .map_err(TokenError::message)?;
    youtube::playlist(&state.client, token, &channel.id, &url)
        .await
        .map_err(|error| error.message().to_owned())
}

#[tauri::command]
async fn apply_video(
    state: State<'_, AppState>,
    video_id: String,
    expected: Metadata,
    draft: Metadata,
) -> Result<ApplyResult, String> {
    let mut connection = state.connection.lock().await;
    let (session, channel) = connected(&mut connection)?;
    let token = session
        .access_token(&state.client)
        .await
        .map_err(TokenError::message)?;
    youtube::apply(
        &state.client,
        token,
        &channel.id,
        &video_id,
        &expected,
        &draft,
    )
    .await
    .map_err(|error| error.message().to_owned())
}

fn connected(
    connection: &mut Option<Connection>,
) -> Result<(&mut Session, &Channel), &'static str> {
    match connection {
        Some(Connection {
            session,
            channel: Some(channel),
        }) => Ok((session, channel)),
        _ => Err("Google に接続してください。"),
    }
}

#[tauri::command]
async fn copy_description(app: tauri::AppHandle, description: String) -> Result<(), String> {
    app.clipboard()
        .write_text(description)
        .map_err(|_| "概要欄をクリップボードにコピーできませんでした。".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let client = Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("failed to initialize the HTTP client");
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            client,
            connection: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            restore_google,
            connect_google,
            disconnect_google,
            load_playlist,
            apply_video,
            copy_description
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Tauri application");
}
