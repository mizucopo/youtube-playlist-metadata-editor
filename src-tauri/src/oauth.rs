use std::time::{Duration, Instant, SystemTime};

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

pub(crate) use crate::credential_store::Credentials;
use crate::credential_store::{self, StoredGrant};

const TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";
const YOUTUBE_SCOPE: &str = "https://www.googleapis.com/auth/youtube.force-ssl";

impl StoredGrant {
    fn replace_refresh_token(&mut self, replacement: Option<String>) -> bool {
        if let Some(replacement) = replacement
            && !replacement.is_empty()
            && replacement != self.refresh_token
        {
            self.refresh_token = replacement;
            true
        } else {
            false
        }
    }

    async fn refresh(&self, client: &Client) -> Result<TokenResponse, TokenError> {
        fetch_token(
            client,
            &self.credentials,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", &self.refresh_token),
            ],
        )
        .await
    }

    pub(crate) async fn revoke(&self, client: &Client) -> Result<(), String> {
        let response = client
            .post(REVOKE_ENDPOINT)
            .form(&[("token", self.refresh_token.as_str())])
            .send()
            .await
            .map_err(
                |_| "Google に接続できませんでした。アクセス許可の取り消しを再試行してください。",
            )?;
        if response.status().is_success()
            || (response.status() == StatusCode::BAD_REQUEST
                && response
                    .json::<OAuthError>()
                    .await
                    .is_ok_and(|body| body.error == "invalid_token"))
        {
            return Ok(());
        }
        Err("Google のアクセス許可を取り消せませんでした。再試行してください。".into())
    }
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: u64,
    refresh_token: Option<String>,
}

#[derive(Deserialize)]
struct OAuthError {
    error: String,
}

#[derive(Debug)]
pub(crate) enum TokenError {
    Reauthorize,
    Retry(String),
}

pub(crate) struct Session {
    pub(crate) grant: StoredGrant,
    access_token: String,
    refresh_after: RenewalDeadline,
    grant_changed: bool,
}

impl Session {
    fn new(mut grant: StoredGrant, token: TokenResponse, first_save: bool) -> Self {
        let rotated = grant.replace_refresh_token(token.refresh_token);
        Self {
            grant,
            access_token: token.access_token,
            refresh_after: RenewalDeadline::new(token.expires_in),
            grant_changed: first_save || rotated,
        }
    }

    pub(crate) async fn restore(client: &Client, grant: StoredGrant) -> Result<Self, TokenError> {
        let token = grant.refresh(client).await?;
        Ok(Self::new(grant, token, false))
    }

    pub(crate) fn current_token(&self) -> &str {
        &self.access_token
    }

    pub(crate) fn invalidate_access_token(&mut self) {
        self.refresh_after = RenewalDeadline::new(0);
    }

    pub(crate) async fn persist(&mut self) -> Result<(), &'static str> {
        if self.grant_changed {
            credential_store::save(&self.grant).await?;
            self.grant_changed = false;
        }
        Ok(())
    }

    pub(crate) async fn access_token(&mut self, client: &Client) -> Result<&str, TokenError> {
        if self.refresh_after.is_due(Instant::now(), SystemTime::now()) {
            let token = self.grant.refresh(client).await?;
            self.refresh_after = RenewalDeadline::new(token.expires_in);
            self.access_token = token.access_token;
            self.grant_changed |= self.grant.replace_refresh_token(token.refresh_token);
        }
        self.persist()
            .await
            .map_err(|message| TokenError::Retry(message.into()))?;
        Ok(self.current_token())
    }
}

struct RenewalDeadline {
    monotonic: Instant,
    wall_clock: SystemTime,
}

impl RenewalDeadline {
    fn new(expires_in: u64) -> Self {
        let delay = Duration::from_secs(expires_in.saturating_sub(60));
        let monotonic = Instant::now();
        let wall_clock = SystemTime::now();
        Self {
            monotonic: monotonic.checked_add(delay).unwrap_or(monotonic),
            wall_clock: wall_clock.checked_add(delay).unwrap_or(wall_clock),
        }
    }

    fn is_due(&self, monotonic: Instant, wall_clock: SystemTime) -> bool {
        // Monotonic clocks can pause during suspend. The wall clock can be adjusted backward.
        monotonic >= self.monotonic || wall_clock >= self.wall_clock
    }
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
    let mut token = fetch_token(
        client,
        &credentials,
        &[
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", verifier.as_str()),
        ],
    )
    .await
    .map_err(|error| match error {
        TokenError::Reauthorize => {
            "Google の認証を完了できませんでした。OAuth 設定を確認して再接続してください。".into()
        }
        TokenError::Retry(message) => message,
    })?;
    let refresh_token = token
        .refresh_token
        .take()
        .filter(|token| !token.is_empty())
        .ok_or(
            "Google から更新トークンを取得できませんでした。アクセスを許可して再接続してください。",
        )?;
    let grant = StoredGrant {
        credentials,
        refresh_token,
    };
    Ok(Session::new(grant, token, true))
}

async fn fetch_token(
    client: &Client,
    credentials: &Credentials,
    parameters: &[(&str, &str)],
) -> Result<TokenResponse, TokenError> {
    let form = [
        ("client_id", credentials.client_id.as_str()),
        ("client_secret", credentials.client_secret.as_str()),
    ];
    let response = client
        .post(TOKEN_ENDPOINT)
        .form(&[&form[..], parameters].concat())
        .send()
        .await
        .map_err(|_| TokenError::Retry("Google の認証サーバーに接続できませんでした。".into()))?;
    decode_token(response).await
}

async fn decode_token(response: reqwest::Response) -> Result<TokenResponse, TokenError> {
    let status = response.status();
    if !status.is_success() {
        if matches!(status, StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED)
            && response.json::<OAuthError>().await.is_ok_and(|body| {
                matches!(
                    body.error.as_str(),
                    "invalid_grant" | "invalid_client" | "deleted_client" | "unauthorized_client"
                )
            })
        {
            return Err(TokenError::Reauthorize);
        }
        return Err(TokenError::Retry(format!(
            "Google のトークン取得が失敗しました（HTTP {}）。時間をおいて再試行してください。",
            status.as_u16()
        )));
    }
    response
        .json()
        .await
        .map_err(|_| TokenError::Retry("Google の認証応答を読み取れませんでした。".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refresh_and_revoke_post_encoded_forms_and_use_the_rotated_token() {
        use axum::{http::HeaderMap, routing::post};

        let app = Router::new()
            .route(
                "/token",
                post(|headers: HeaderMap, body: String| async move {
                    assert_eq!(headers["content-type"], "application/x-www-form-urlencoded");
                    assert_eq!(
                        body,
                        concat!(
                            "client_id=client&client_secret=a%2Bb+%26%3D",
                            "&grant_type=refresh_token&refresh_token=old%2F%2B%3D"
                        )
                    );
                    r#"{"access_token":"fresh","expires_in":3600,"refresh_token":"new+/="}"#
                }),
            )
            .route(
                "/revoke",
                post(|headers: HeaderMap, body: String| async move {
                    assert_eq!(headers["content-type"], "application/x-www-form-urlencoded");
                    assert_eq!(body, "token=new%2B%2F%3D");
                    (StatusCode::BAD_REQUEST, r#"{"error":"invalid_token"}"#)
                }),
            );
        let server = crate::http_client::mock::MockHttps::start("oauth2.googleapis.com", app).await;
        let client = server.client(crate::http_client::google());
        let grant = StoredGrant {
            credentials: Credentials {
                client_id: "client".into(),
                client_secret: "a+b &=".into(),
            },
            refresh_token: "old/+=".into(),
        };
        let session = Session::restore(&client, grant).await.unwrap();
        assert_eq!(session.current_token(), "fresh");
        assert!(session.grant_changed);
        session.grant.revoke(&client).await.unwrap();
    }

    fn token_response(status: StatusCode, body: &str) -> reqwest::Response {
        axum::http::Response::builder()
            .status(status)
            .body(body.to_owned())
            .unwrap()
            .into()
    }

    #[test]
    fn token_refresh_is_due_after_suspend_or_a_backward_clock_adjustment() {
        let monotonic = Instant::now();
        let wall_clock = SystemTime::now();
        let delay = Duration::from_secs(3540);
        let deadline = RenewalDeadline {
            monotonic: monotonic + delay,
            wall_clock: wall_clock + delay,
        };
        assert!(!deadline.is_due(monotonic, wall_clock));
        assert!(deadline.is_due(monotonic, wall_clock + delay));
        assert!(deadline.is_due(monotonic + delay, wall_clock));
    }

    #[test]
    fn only_definitive_token_errors_require_reauthorization() {
        tauri::async_runtime::block_on(async {
            for code in [
                "invalid_grant",
                "invalid_client",
                "deleted_client",
                "unauthorized_client",
            ] {
                let body =
                    format!(r#"{{"error":"{code}","error_description":"untrusted details"}}"#);
                let result = decode_token(token_response(StatusCode::BAD_REQUEST, &body)).await;
                assert!(matches!(result, Err(TokenError::Reauthorize)));
            }

            for (status, body) in [
                (
                    StatusCode::BAD_REQUEST,
                    r#"{"error":"temporarily_unavailable"}"#,
                ),
                (StatusCode::BAD_GATEWAY, r#"{"error":"invalid_grant"}"#),
                (StatusCode::TOO_MANY_REQUESTS, ""),
                (StatusCode::UNAUTHORIZED, "invalid response"),
                (StatusCode::OK, "invalid response"),
            ] {
                let result = decode_token(token_response(status, body)).await;
                assert!(matches!(result, Err(TokenError::Retry(_))));
            }
        });
    }

    #[test]
    fn restored_session_keeps_the_grant_unless_google_rotates_the_refresh_token() {
        tauri::async_runtime::block_on(async {
            for (body, expected, changed) in [
                (
                    r#"{"access_token":"fresh","expires_in":3600}"#,
                    "original",
                    false,
                ),
                (
                    r#"{"access_token":"fresh","expires_in":3600,"refresh_token":"rotated"}"#,
                    "rotated",
                    true,
                ),
            ] {
                // Only the OAuth client and refresh token are stored between runs.
                let grant = serde_json::from_str(
                    r#"{"credentials":{"client_id":"client","client_secret":"secret"},"refresh_token":"original"}"#,
                )
                .unwrap();
                let token = decode_token(token_response(StatusCode::OK, body))
                    .await
                    .unwrap();
                let session = Session::new(grant, token, false);
                assert_eq!(session.current_token(), "fresh");
                assert_eq!(session.grant.refresh_token, expected);
                assert_eq!(session.grant_changed, changed);
                assert!(
                    serde_json::to_value(&session.grant)
                        .unwrap()
                        .get("access_token")
                        .is_none()
                );
            }
        });
    }

    #[test]
    fn authorization_opens_google_and_propagates_browser_failure() {
        tauri::async_runtime::block_on(async {
            let credentials = Credentials {
                client_id: "client".into(),
                client_secret: "secret".into(),
            };
            let client = crate::http_client::google().build().unwrap();
            let result = authorize(&client, credentials, |url| {
                let url = Url::parse(url).unwrap();
                assert_eq!(
                    url.origin().ascii_serialization(),
                    "https://accounts.google.com"
                );
                assert_eq!(url.path(), "/o/oauth2/v2/auth");
                assert!(!url.query_pairs().any(|(key, _)| key == "client_secret"));
                Err("browser failed".into())
            })
            .await;
            assert_eq!(result.err().as_deref(), Some("browser failed"));
        });
    }

    #[test]
    fn cancelling_browser_authorization_releases_the_callback_listener() {
        tauri::async_runtime::block_on(async {
            let (opened, port) = tokio::sync::oneshot::channel();
            let attempt = tokio::spawn(async move {
                let credentials = Credentials {
                    client_id: "client".into(),
                    client_secret: "secret".into(),
                };
                let client = crate::http_client::google().build().unwrap();
                authorize(&client, credentials, |url| {
                    let url = Url::parse(url).unwrap();
                    let (_, redirect) = url
                        .query_pairs()
                        .find(|(key, _)| key == "redirect_uri")
                        .unwrap();
                    opened
                        .send(Url::parse(&redirect).unwrap().port().unwrap())
                        .unwrap();
                    Ok(())
                })
                .await
            });
            let address = ("127.0.0.1", port.await.unwrap());
            assert!(TcpListener::bind(address).await.is_err());
            attempt.abort();
            assert!(attempt.await.is_err_and(|error| error.is_cancelled()));
            timeout(Duration::from_secs(5), async {
                while TcpListener::bind(address).await.is_err() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the browser callback listener remained open after cancellation");
        });
    }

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
