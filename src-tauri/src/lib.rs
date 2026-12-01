mod oauth;
mod youtube;

use std::time::Duration;

use oauth::{Credentials, Session};
use reqwest::Client;
use tauri::State;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;
use youtube::{ApplyResult, Channel, Metadata, Playlist};

struct Connection {
    session: Session,
    channel: Channel,
}

struct AppState {
    client: Client,
    connection: Mutex<Option<Connection>>,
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
    let token = session.access_token(&state.client).await?;
    let channel = youtube::channel(&state.client, token)
        .await
        .map_err(|error| error.message().to_owned())?;
    *connection = Some(Connection {
        session,
        channel: channel.clone(),
    });
    Ok(channel)
}

#[tauri::command]
async fn disconnect_google(state: State<'_, AppState>) -> Result<(), String> {
    let mut connection = state.connection.lock().await;
    if let Some(active) = connection.as_ref() {
        active.session.revoke(&state.client).await?;
        *connection = None;
    }
    Ok(())
}

#[tauri::command]
async fn load_playlist(state: State<'_, AppState>, url: String) -> Result<Playlist, String> {
    let mut connection = state.connection.lock().await;
    let active = connection.as_mut().ok_or("Google に接続してください。")?;
    let token = active.session.access_token(&state.client).await?;
    youtube::playlist(&state.client, token, &active.channel.id, &url)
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
    let active = connection.as_mut().ok_or("Google に接続してください。")?;
    let token = active.session.access_token(&state.client).await?;
    youtube::apply(
        &state.client,
        token,
        &active.channel.id,
        &video_id,
        &expected,
        &draft,
    )
    .await
    .map_err(|error| error.message().to_owned())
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
            connect_google,
            disconnect_google,
            load_playlist,
            apply_video,
            copy_description
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Tauri application");
}
