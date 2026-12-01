use std::time::{Duration, Instant};

use axum::{
    Router,
    extract::{Query, State},
    http::StatusCode,
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Url};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, sync::mpsc, time::timeout};

const TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";
const YOUTUBE_SCOPE: &str = "https://www.googleapis.com/auth/youtube.force-ssl";

#[derive(Deserialize)]
pub(crate) struct Credentials {
    client_id: String,
    client_secret: String,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: u64,
    refresh_token: Option<String>,
}

pub(crate) struct Session {
    credentials: Credentials,
    token: TokenResponse,
    refresh_after: Instant,
}

impl Session {
    pub(crate) async fn revoke(&self, client: &Client) -> Result<(), String> {
        let token = self
            .token
            .refresh_token
            .as_deref()
            .unwrap_or(&self.token.access_token);
        let response = client
            .post(REVOKE_ENDPOINT)
            .form(&[("token", token)])
            .send()
            .await
            .map_err(
                |_| "Google に接続できませんでした。アクセス許可の取り消しを再試行してください。",
            )?;
        if response.status().is_success() {
            return Ok(());
        }
        if response.status() == StatusCode::BAD_REQUEST
            && response
                .json::<serde_json::Value>()
                .await
                .is_ok_and(|body| body["error"] == "invalid_token")
        {
            return Ok(());
        }
        Err("Google のアクセス許可を取り消せませんでした。再試行してください。".into())
    }

    pub(crate) async fn access_token(&mut self, client: &Client) -> Result<&str, String> {
        if Instant::now() >= self.refresh_after {
            let refresh_token =
                self.token.refresh_token.as_deref().ok_or(
                    "接続の有効期限が切れました。切断してから Google に再接続してください。",
                )?;
            let mut renewed = fetch_token(
                client,
                &self.credentials,
                &[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh_token),
                ],
            )
            .await?;
            self.refresh_after = renewal_time(&renewed);
            renewed.refresh_token = renewed
                .refresh_token
                .or_else(|| self.token.refresh_token.take());
            self.token = renewed;
        }
        Ok(&self.token.access_token)
    }
}

fn renewal_time(token: &TokenResponse) -> Instant {
    Instant::now() + Duration::from_secs(token.expires_in.saturating_sub(60))
}

fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

#[derive(Deserialize)]
struct Callback {
    state: Option<String>,
    code: Option<String>,
    error: Option<String>,
}

#[derive(Clone)]
struct PendingGrant {
    state: String,
    result: mpsc::Sender<Result<String, &'static str>>,
}

async fn callback(
    State(grant): State<PendingGrant>,
    Query(query): Query<Callback>,
) -> (StatusCode, &'static str) {
    if query.state.as_deref() != Some(grant.state.as_str()) {
        return (StatusCode::BAD_REQUEST, "Invalid authorization state.");
    }
    let (result, message) = match (query.error, query.code) {
        (None, Some(code)) if !code.is_empty() => (
            Ok(code),
            "Google authorization received. You can close this tab and return to the app.",
        ),
        (Some(_), _) => (
            Err("Google の認証がキャンセルされたか、許可されませんでした。"),
            "Google authorization was declined. You can return to the app.",
        ),
        _ => return (StatusCode::BAD_REQUEST, "Missing authorization code."),
    };
    match grant.result.try_send(result) {
        Ok(()) => (StatusCode::OK, message),
        Err(_) => (StatusCode::GONE, "This authorization is no longer pending."),
    }
}

pub(crate) async fn authorize(
    client: &Client,
    credentials: Credentials,
    open_browser: impl FnOnce(&str) -> Result<(), String>,
) -> Result<Session, String> {
    if credentials.client_id.trim().is_empty() || credentials.client_secret.trim().is_empty() {
        return Err("デスクトップ アプリ用の OAuth クライアント JSON を選んでください。".into());
    }

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "Google 認証の戻り先を開けませんでした。")?;
    let port = listener
        .local_addr()
        .map_err(|_| "認証用ポートが不明です。")?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/oauth/callback");
    let verifier = random_token();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = random_token();
    let mut url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth")
        .expect("the Google authorization URL is valid");
    url.query_pairs_mut().extend_pairs([
        ("client_id", credentials.client_id.as_str()),
        ("redirect_uri", redirect_uri.as_str()),
        ("response_type", "code"),
        ("scope", YOUTUBE_SCOPE),
        ("access_type", "offline"),
        ("prompt", "select_account consent"),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("state", state.as_str()),
    ]);

    let (result, mut response) = mpsc::channel(1);
    let app = Router::new()
        .route("/oauth/callback", get(callback))
        .with_state(PendingGrant { state, result });
    open_browser(url.as_str())?;
    let (shutdown, stop) = tokio::sync::oneshot::channel::<()>();
    let server = tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stop.await;
            })
            .await;
    });
    let code = timeout(Duration::from_secs(180), response.recv()).await;
    let _ = shutdown.send(());
    // Give the browser time to receive the response, then close any idle clients.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        server.abort();
    });
    let code = code
        .map_err(|_| "Google 認証がタイムアウトしました。再接続してください。")?
        .ok_or("Google 認証の受信を終了しました。")??;
    let token = fetch_token(
        client,
        &credentials,
        &[
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", verifier.as_str()),
        ],
    )
    .await?;
    Ok(Session {
        refresh_after: renewal_time(&token),
        credentials,
        token,
    })
}

async fn fetch_token(
    client: &Client,
    credentials: &Credentials,
    parameters: &[(&str, &str)],
) -> Result<TokenResponse, String> {
    let form = [
        ("client_id", credentials.client_id.as_str()),
        ("client_secret", credentials.client_secret.as_str()),
    ];
    let response = client
        .post(TOKEN_ENDPOINT)
        .form(&[&form[..], parameters].concat())
        .send()
        .await
        .map_err(|_| "Google の認証サーバーに接続できませんでした。")?;
    if !response.status().is_success() {
        return Err(format!(
            "Google のトークン取得が失敗しました（HTTP {}）。OAuth 設定を確認して再接続してください。",
            response.status().as_u16()
        ));
    }
    response
        .json()
        .await
        .map_err(|_| "Google の認証応答を読み取れませんでした。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_accepts_only_the_matching_state_and_routes_denial() {
        tauri::async_runtime::block_on(async {
            let (result, mut response) = mpsc::channel(1);
            let grant = PendingGrant {
                state: "state".into(),
                result,
            };
            let (status, _) = callback(
                State(grant.clone()),
                Query(Callback {
                    state: Some("wrong".into()),
                    code: Some("code".into()),
                    error: None,
                }),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(response.try_recv().is_err());

            let (status, _) = callback(
                State(grant.clone()),
                Query(Callback {
                    state: Some("state".into()),
                    code: Some("code".into()),
                    error: None,
                }),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(response.try_recv(), Ok(Ok("code".into())));

            let (status, _) = callback(
                State(grant),
                Query(Callback {
                    state: Some("state".into()),
                    code: None,
                    error: Some("access_denied".into()),
                }),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            assert!(response.try_recv().unwrap().is_err());
        });
    }
}
