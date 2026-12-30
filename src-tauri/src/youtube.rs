use std::collections::{HashMap, HashSet};

use reqwest::{Client, RequestBuilder, StatusCode, header::IF_MATCH};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

#[cfg(feature = "apply-diagnostics")]
mod diagnostics;

const API_BASE: &str = "https://www.googleapis.com/youtube/v3";
const PAGE_SIZE: usize = 50;
const VIDEOS_PARTS: &str = "snippet,status,liveStreamingDetails";
const FOREIGN_VIDEO: &str = "接続中のチャンネルの動画ではありません。";
const UNAVAILABLE_VIDEO: &str = "動画情報を取得できません。削除済みか、閲覧権限がありません。";

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Metadata {
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) description: String,
}

#[derive(Clone, Serialize)]
pub(crate) struct Channel {
    pub(crate) id: String,
    pub(crate) title: String,
}

#[derive(Serialize)]
pub(crate) struct Playlist {
    id: String,
    items: Vec<PlaylistItem>,
}

#[derive(Serialize)]
pub(crate) struct PlaylistChoice {
    id: String,
    title: String,
}

#[derive(Serialize)]
pub(crate) struct VideoDetails {
    metadata: Metadata,
    privacy: Privacy,
    live: BroadcastState,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlaylistItem {
    entry_id: String,
    video_id: Option<String>,
    metadata: Metadata,
    privacy: Privacy,
    live: BroadcastState,
    unavailable_reason: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Privacy {
    Public,
    Unlisted,
    Private,
    #[default]
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum BroadcastState {
    Video,
    Upcoming,
    Live,
    Ended,
    Unknown,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ApplyResult {
    Saved { metadata: Metadata },
    Conflict { metadata: Metadata },
}

#[derive(Debug)]
pub(crate) enum ApiError {
    Message(String),
    Unauthorized,
}

impl ApiError {
    fn new(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }

    pub(crate) fn message(&self) -> &str {
        match self {
            Self::Message(message) => message,
            Self::Unauthorized => "Google の認証で YouTube API を利用できませんでした。",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", bound(deserialize = "T: Deserialize<'de>"))]
struct ResourceList<T> {
    #[serde(default)]
    items: Vec<T>,
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
struct NamedResource {
    id: String,
    snippet: TitleSnippet,
}

#[derive(Deserialize)]
struct TitleSnippet {
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaylistResource {
    id: String,
    #[serde(default)]
    snippet: PlaylistSnippet,
    #[serde(default)]
    content_details: VideoReference,
    #[serde(default)]
    status: VideoStatus,
}

impl PlaylistResource {
    fn video_id(&self) -> Option<&str> {
        self.content_details
            .video_id
            .as_deref()
            .or(self.snippet.resource_id.video_id.as_deref())
            .filter(|id| valid_id(id))
    }

    fn into_item(self, videos: &HashMap<String, VideoResource>, channel_id: &str) -> PlaylistItem {
        let video_id = self.video_id().map(str::to_owned);
        let details = video_id.as_ref().and_then(|id| videos.get(id));
        let reported_privacy = details.map_or(self.status.privacy_status, |video| {
            video.status.privacy_status
        });
        let mut item = PlaylistItem {
            entry_id: self.id,
            video_id,
            metadata: Metadata {
                title: self.snippet.title,
                description: self.snippet.description,
            },
            privacy: match reported_privacy {
                Privacy::Unlisted | Privacy::Private => reported_privacy,
                _ => Privacy::Unknown,
            },
            live: BroadcastState::Unknown,
            unavailable_reason: None,
        };
        item.unavailable_reason = match details {
            Some(video) => match video.available_snippet() {
                Ok(snippet) => {
                    item.metadata = snippet.metadata.clone();
                    item.privacy = video.status.privacy_status;
                    item.live = video.live(snippet);
                    (snippet.channel_id != channel_id).then_some(FOREIGN_VIDEO)
                }
                Err(reason) => Some(reason),
            },
            None if item.video_id.is_none() => Some("動画 ID を取得できませんでした。"),
            None if item.privacy == Privacy::Private => {
                Some("非公開のため動画情報を取得できません。")
            }
            None => Some(UNAVAILABLE_VIDEO),
        };
        item
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaylistSnippet {
    #[serde(default)]
    title: String,
    #[serde(default)]
    description: String,
    position: Option<u64>,
    #[serde(default)]
    resource_id: VideoReference,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VideoReference {
    video_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VideoResource {
    id: String,
    etag: Option<String>,
    snippet: Option<VideoSnippet>,
    #[serde(default)]
    status: VideoStatus,
    #[serde(default)]
    live_streaming_details: LiveStreamingDetails,
}

impl VideoResource {
    fn available_snippet(&self) -> Result<&VideoSnippet, &'static str> {
        match self.status.upload_status.as_deref() {
            Some("deleted") => return Err("動画は削除されています。"),
            Some("failed" | "rejected") => return Err("動画のアップロードに失敗しています。"),
            _ => {}
        }
        if self.status.privacy_status == Privacy::Unknown {
            return Err("動画の公開状態を取得できませんでした。");
        }
        self.snippet
            .as_ref()
            .filter(|snippet| !snippet.channel_id.is_empty())
            .ok_or(UNAVAILABLE_VIDEO)
    }

    fn live(&self, snippet: &VideoSnippet) -> BroadcastState {
        let details = &self.live_streaming_details;
        if details.actual_end_time.is_some() {
            BroadcastState::Ended
        } else if snippet.live_broadcast_content.as_deref() == Some("live")
            || details.actual_start_time.is_some()
        {
            BroadcastState::Live
        } else if snippet.live_broadcast_content.as_deref() == Some("upcoming")
            || details.scheduled_start_time.is_some()
        {
            BroadcastState::Upcoming
        } else {
            BroadcastState::Video
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VideoSnippet {
    #[serde(flatten)]
    metadata: Metadata,
    channel_id: String,
    category_id: Option<String>,
    tags: Option<Vec<String>>,
    default_language: Option<String>,
    default_audio_language: Option<String>,
    live_broadcast_content: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VideoStatus {
    #[serde(default)]
    privacy_status: Privacy,
    upload_status: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveStreamingDetails {
    actual_start_time: Option<String>,
    actual_end_time: Option<String>,
    scheduled_start_time: Option<String>,
}

#[derive(Serialize)]
struct VideoUpdate<'a> {
    id: &'a str,
    snippet: SnippetUpdate<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SnippetUpdate<'a> {
    #[serde(flatten)]
    metadata: &'a Metadata,
    category_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_language: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_audio_language: Option<&'a str>,
}

#[derive(Clone, Copy)]
enum VideoRead {
    Details,
    BatchApply,
    IndividualApply,
}

struct YouTube<'a> {
    client: &'a Client,
    access_token: &'a str,
    base: &'a str,
}

impl<'a> YouTube<'a> {
    fn new(client: &'a Client, access_token: &'a str) -> Self {
        Self {
            client,
            access_token,
            base: API_BASE,
        }
    }

    fn get(&self, path: &str) -> RequestBuilder {
        self.client
            .get(format!("{}/{path}", self.base))
            .bearer_auth(self.access_token)
    }

    async fn read_playlist(&self, channel_id: &str, id: String) -> Result<Playlist, ApiError> {
        let mut entries: Vec<PlaylistResource> = self
            .playlist_pages(
                "playlistItems",
                &[
                    ("part", "snippet,contentDetails,status"),
                    ("playlistId", &id),
                ],
            )
            .await?;
        entries.sort_by_key(|entry| entry.snippet.position.unwrap_or(u64::MAX));
        let mut seen = HashSet::new();
        let video_ids: Vec<_> = entries
            .iter()
            .filter_map(PlaylistResource::video_id)
            .filter(|id| seen.insert(*id))
            .collect();
        let mut videos = HashMap::new();
        for batch in video_ids.chunks(PAGE_SIZE) {
            let details = self.read_video_batch(batch).await?;
            videos.extend(details.into_iter().map(|video| (video.id.clone(), video)));
        }

        Ok(Playlist {
            id,
            items: entries
                .into_iter()
                .map(|entry| entry.into_item(&videos, channel_id))
                .collect(),
        })
    }

    async fn owned_playlists(&self) -> Result<Vec<PlaylistChoice>, ApiError> {
        let resources: Vec<NamedResource> = self
            .playlist_pages("playlists", &[("part", "snippet"), ("mine", "true")])
            .await?;
        let mut seen_ids = HashSet::new();
        Ok(resources
            .into_iter()
            .filter(|resource| seen_ids.insert(resource.id.clone()))
            .map(|resource| PlaylistChoice {
                id: resource.id,
                title: resource.snippet.title,
            })
            .collect())
    }

    async fn confirm_playlist_deleted(&self, id: &str) -> Result<bool, ApiError> {
        if !valid_id(id) {
            return Err(ApiError::new("無効なプレイリスト ID です。"));
        }
        let response = self
            .get("playlistItems")
            .query(&[("part", "id"), ("playlistId", id), ("maxResults", "1")])
            .send()
            .await?;
        let status = response.status();
        if status.is_success() {
            return Ok(false);
        }
        let errors = error_reasons(response).await?;
        match (status, errors.as_slice()) {
            (StatusCode::NOT_FOUND, [error]) => Ok(error.reason == "playlistNotFound"),
            (StatusCode::NOT_FOUND, _) => Ok(false),
            (StatusCode::FORBIDDEN, [error]) if error.reason == "playlistItemsNotAccessible" => {
                Ok(false)
            }
            _ => Err(api_error(status, &errors)),
        }
    }

    async fn playlist_pages<T: DeserializeOwned>(
        &self,
        endpoint: &str,
        query: &[(&str, &str)],
    ) -> Result<Vec<T>, ApiError> {
        let mut entries = Vec::new();
        let mut seen_page_tokens = HashSet::new();
        let mut page_token = None;
        loop {
            let mut request = self
                .get(endpoint)
                .query(query)
                .query(&[("maxResults", PAGE_SIZE)]);
            if let Some(token) = page_token {
                request = request.query(&[("pageToken", token)]);
            }
            let response: ResourceList<T> = json_response(request.send().await?).await?;
            entries.extend(response.items);
            let Some(token) = response.next_page_token else {
                break;
            };
            if !seen_page_tokens.insert(token.clone()) {
                return Err(ApiError::new(
                    "プレイリストのページを最後まで取得できませんでした。",
                ));
            }
            page_token = Some(token);
        }
        Ok(entries)
    }

    async fn read_video_batch(&self, batch: &[&str]) -> Result<Vec<VideoResource>, ApiError> {
        if let Some(details) = self
            .read_video_details(VideoRead::Details, &batch.join(","))
            .await?
        {
            return Ok(details);
        }
        // A videoNotFound response can suppress other videos in the same batch.
        let mut details = Vec::new();
        if batch.len() > 1 {
            for id in batch {
                if let Some(video) = self.read_video_details(VideoRead::Details, id).await? {
                    details.extend(video);
                }
            }
        }
        Ok(details)
    }

    async fn read_video_details(
        &self,
        read: VideoRead,
        ids: &str,
    ) -> Result<Option<Vec<VideoResource>>, ApiError> {
        let parts = match read {
            VideoRead::Details => VIDEOS_PARTS,
            VideoRead::BatchApply | VideoRead::IndividualApply => "snippet,status",
        };
        let response = self
            .get("videos")
            .query(&[("part", parts), ("id", ids)])
            .send()
            .await?;
        #[cfg(feature = "apply-diagnostics")]
        let response = match read {
            VideoRead::IndividualApply => diagnostics::observe("videos.list", response).await,
            _ => response,
        };
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let response: ResourceList<VideoResource> = json_response(response).await?;
        Ok(Some(response.items))
    }

    async fn read_video(&self, video_id: &str, read: VideoRead) -> Result<VideoResource, ApiError> {
        validate_video_id(video_id).map_err(ApiError::new)?;
        self.read_video_details(read, video_id)
            .await?
            .unwrap_or_default()
            .into_iter()
            .find(|video| video.id == video_id)
            .ok_or_else(|| ApiError::new(UNAVAILABLE_VIDEO))
    }

    async fn refresh_video(
        &self,
        channel_id: &str,
        video_id: &str,
    ) -> Result<VideoDetails, ApiError> {
        let video = self.read_video(video_id, VideoRead::Details).await?;
        let snippet = owned_snippet(&video, channel_id)?;
        Ok(VideoDetails {
            metadata: snippet.metadata.clone(),
            privacy: video.status.privacy_status,
            live: video.live(snippet),
        })
    }

    async fn update_video(
        &self,
        channel_id: &str,
        video_id: &str,
        expected: &Metadata,
        draft: &Metadata,
        individual: bool,
    ) -> Result<ApplyResult, ApiError> {
        let read = if individual {
            VideoRead::IndividualApply
        } else {
            VideoRead::BatchApply
        };
        let current = self.read_video(video_id, read).await?;
        let snippet = owned_snippet(&current, channel_id)?;
        // Only batch retries may silently accept a change that already matches the draft.
        if &snippet.metadata != expected && (individual || &snippet.metadata != draft) {
            return Ok(ApplyResult::Conflict {
                metadata: snippet.metadata.clone(),
            });
        }
        if &snippet.metadata == draft {
            return Ok(ApplyResult::Saved {
                metadata: snippet.metadata.clone(),
            });
        }
        let category_id = snippet
            .category_id
            .as_deref()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                ApiError::new("現在のカテゴリを取得できなかったため、適用を中止しました。")
            })?;
        let etag = current
            .etag
            .as_deref()
            .and_then(if_match_value)
            .ok_or_else(|| {
                ApiError::new("現在の更新識別子を取得できなかったため、適用を中止しました。")
            })?;

        // YouTube can return zxx for videos with no spoken language but reject
        // it on update. Omitting a previously set language would reset it to en-US.
        let default_language = snippet.default_language.as_deref();
        let default_audio_language = match snippet.default_audio_language.as_deref() {
            Some("zxx") => Some(
                default_language
                    .filter(|language| !language.trim().is_empty() && *language != "zxx")
                    .ok_or_else(|| ApiError::new(
                        "動画の言語が「該当なし」です。YouTube Studio で「タイトルと説明の言語」を設定してから、もう一度適用してください。",
                    ))?,
            ),
            audio => audio,
        };

        // Updating a part replaces all its writable fields, so carry forward the
        // current snippet settings and keep other parts out of the request.
        let request = VideoUpdate {
            id: video_id,
            snippet: SnippetUpdate {
                metadata: draft,
                category_id,
                tags: snippet.tags.as_deref(),
                default_language,
                default_audio_language,
            },
        };
        let response = self
            .client
            .put(format!("{}/videos", self.base))
            .query(&[("part", "snippet")])
            .bearer_auth(self.access_token)
            .header(IF_MATCH, etag)
            .json(&request)
            .send()
            .await?;
        #[cfg(feature = "apply-diagnostics")]
        let response = if individual {
            diagnostics::observe("videos.update", response).await
        } else {
            response
        };
        if response.status() == StatusCode::PRECONDITION_FAILED {
            let latest = self.read_video(video_id, read).await?;
            let metadata = owned_snippet(&latest, channel_id)?.metadata.clone();
            return Ok(if !individual && &metadata == draft {
                ApplyResult::Saved { metadata }
            } else {
                ApplyResult::Conflict { metadata }
            });
        }
        let updated: VideoResource = json_response(response).await?;
        let metadata = updated
            .snippet
            .filter(|snippet| updated.id == video_id && snippet.channel_id == channel_id)
            .ok_or_else(|| ApiError::new("YouTube の応答から保存結果を確認できませんでした。"))?
            .metadata;
        Ok(ApplyResult::Saved { metadata })
    }
}

fn owned_snippet<'a>(
    video: &'a VideoResource,
    channel_id: &str,
) -> Result<&'a VideoSnippet, ApiError> {
    let snippet = video.available_snippet().map_err(ApiError::new)?;
    if snippet.channel_id != channel_id {
        return Err(ApiError::new(FOREIGN_VIDEO));
    }
    Ok(snippet)
}

fn if_match_value(etag: &str) -> Option<String> {
    let opaque = etag
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .unwrap_or(etag);
    if opaque.is_empty()
        || !opaque
            .bytes()
            .all(|byte| matches!(byte, b'!' | b'#'..=b'~'))
    {
        return None;
    }
    Some(format!("\"{opaque}\""))
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn validate_video_id(video_id: &str) -> Result<(), &'static str> {
    if valid_id(video_id) {
        Ok(())
    } else {
        Err("無効な動画 ID です。")
    }
}

pub(crate) fn video_url(video_id: &str, studio: bool) -> Result<String, &'static str> {
    validate_video_id(video_id)?;
    Ok(if studio {
        format!("https://studio.youtube.com/video/{video_id}/edit")
    } else {
        format!("https://www.youtube.com/watch?v={video_id}")
    })
}

#[derive(Deserialize)]
struct ErrorResponse {
    error: ErrorDetails,
}

#[derive(Deserialize)]
struct ErrorDetails {
    #[serde(default)]
    errors: Vec<ErrorReason>,
}

#[derive(Deserialize)]
struct ErrorReason {
    reason: String,
}

impl From<reqwest::Error> for ApiError {
    fn from(error: reqwest::Error) -> Self {
        let message = if error.is_timeout() {
            "YouTube API の応答がタイムアウトしました。"
        } else if error.is_decode() {
            "YouTube API の応答を読み取れませんでした。"
        } else {
            "YouTube API に接続できませんでした。"
        };
        Self::new(message)
    }
}

async fn json_response<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, ApiError> {
    let status = response.status();
    if status.is_success() {
        return Ok(response.json().await?);
    }
    Err(api_error(status, &error_reasons(response).await?))
}

async fn error_reasons(response: reqwest::Response) -> Result<Vec<ErrorReason>, ApiError> {
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(ApiError::Unauthorized);
    }
    Ok(response
        .json::<ErrorResponse>()
        .await
        .map(|response| response.error.errors)
        .unwrap_or_default())
}

fn api_error(status: StatusCode, errors: &[ErrorReason]) -> ApiError {
    let reason = errors.first().map(|error| error.reason.as_str());
    let message = match (status, reason) {
        (_, Some("accessNotConfigured" | "serviceDisabled")) => {
            "Google Cloud プロジェクトで YouTube Data API v3 を有効にしてください。"
        }
        (_, Some("quotaExceeded" | "dailyLimitExceeded")) => {
            "YouTube Data API の利用上限に達しました。"
        }
        (_, Some("playlistNotFound")) => "プレイリストが見つかりませんでした。",
        (_, Some("playlistItemsNotAccessible")) => "このプレイリストを閲覧する権限がありません。",
        (_, Some("youtubeSignupRequired" | "channelNotFound")) => {
            "このアカウントの YouTube チャンネルを確認できませんでした。"
        }
        (_, Some("invalidTitle")) => {
            "YouTube がタイトルを受け付けませんでした。内容を確認してください。"
        }
        (_, Some("invalidDescription")) => {
            "YouTube が概要欄を受け付けませんでした。内容を確認してください。"
        }
        (_, Some("invalidTags")) => "YouTube が動画の既存のタグを受け付けませんでした。",
        (StatusCode::FORBIDDEN, _) => "YouTube API が操作を許可しませんでした。",
        (StatusCode::TOO_MANY_REQUESTS, _) => {
            "YouTube API への要求が多すぎます。時間をおいて再試行してください。"
        }
        _ => "YouTube API がリクエストを処理できませんでした。",
    };
    ApiError::new(format!("{message} (HTTP {})", status.as_u16()))
}

pub(crate) async fn channel(client: &Client, access_token: &str) -> Result<Channel, ApiError> {
    let api = YouTube::new(client, access_token);
    let response: ResourceList<NamedResource> = json_response(
        api.get("channels")
            .query(&[("part", "snippet"), ("mine", "true"), ("maxResults", "2")])
            .send()
            .await?,
    )
    .await?;
    let mut channels = response.items.into_iter();
    let channel = channels.next().ok_or_else(|| {
        ApiError::new("接続したアカウントに YouTube チャンネルが見つかりませんでした。")
    })?;
    if channels.next().is_some() || response.next_page_token.is_some() {
        return Err(ApiError::new(
            "接続するチャンネルを特定できませんでした。Google の認証画面でチャンネルを選択してください。",
        ));
    }
    Ok(Channel {
        id: channel.id,
        title: channel.snippet.title,
    })
}

pub(crate) async fn owned_playlists(
    client: &Client,
    access_token: &str,
) -> Result<Vec<PlaylistChoice>, ApiError> {
    YouTube::new(client, access_token).owned_playlists().await
}

pub(crate) async fn confirm_playlist_deleted(
    client: &Client,
    access_token: &str,
    playlist_id: &str,
) -> Result<bool, ApiError> {
    YouTube::new(client, access_token)
        .confirm_playlist_deleted(playlist_id)
        .await
}

pub(crate) async fn playlist(
    client: &Client,
    access_token: &str,
    channel_id: &str,
    id: String,
) -> Result<Playlist, ApiError> {
    if !valid_id(&id) {
        return Err(ApiError::new("無効なプレイリスト ID です。"));
    }
    YouTube::new(client, access_token)
        .read_playlist(channel_id, id)
        .await
}

pub(crate) async fn refresh(
    client: &Client,
    access_token: &str,
    channel_id: &str,
    video_id: &str,
) -> Result<VideoDetails, ApiError> {
    YouTube::new(client, access_token)
        .refresh_video(channel_id, video_id)
        .await
}

pub(crate) async fn apply(
    client: &Client,
    access_token: &str,
    channel_id: &str,
    video_id: &str,
    expected: &Metadata,
    draft: &Metadata,
    individual: bool,
) -> Result<ApplyResult, ApiError> {
    YouTube::new(client, access_token)
        .update_video(channel_id, video_id, expected, draft, individual)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::Url;
    use serde_json::{Value, json};
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
        time::Duration,
    };

    struct Request {
        method: String,
        url: Url,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    #[test]
    fn only_unauthorized_http_responses_signal_token_refresh() {
        tauri::async_runtime::block_on(async {
            for (status, unauthorized) in [(401, true), (403, false), (503, false)] {
                let response = axum::http::Response::builder()
                    .status(status)
                    .body("{}")
                    .unwrap()
                    .into();
                let result = json_response::<Value>(response).await;
                assert_eq!(matches!(result, Err(ApiError::Unauthorized)), unauthorized);
            }
        });
    }

    fn with_mock_api(
        responses: Vec<(u16, Value)>,
        test: impl FnOnce(&YouTube<'_>),
    ) -> Vec<Request> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, json) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap().to_owned();
                let url = Url::parse(&format!("http://mock{}", parts.next().unwrap())).unwrap();
                let mut headers = HashMap::new();
                loop {
                    line.clear();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    let (name, value) = line.split_once(':').unwrap();
                    headers.insert(name.to_ascii_lowercase(), value.trim().to_owned());
                }
                let length = headers
                    .get("content-length")
                    .map_or(0, |value| value.parse().unwrap());
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                requests.push(Request {
                    method,
                    url,
                    headers,
                    body,
                });
                let json = json.to_string();
                write!(
                    stream,
                    "HTTP/1.1 {status} Mock\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{json}",
                    json.len(),
                )
                .unwrap();
            }
            requests
        });
        let client = crate::http_client::google()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        test(&YouTube {
            base: &base,
            client: &client,
            access_token: "test-token",
        });
        server.join().unwrap()
    }

    fn metadata(title: &str, description: &str) -> Metadata {
        Metadata {
            title: title.to_owned(),
            description: description.to_owned(),
        }
    }

    fn video(id: &str, channel: &str, title: &str, description: &str) -> Value {
        json!({
            "id": id,
            "etag": "\"rev-1\"",
            "snippet": {
                "channelId": channel,
                "title": title,
                "description": description,
                "categoryId": "22",
                "tags": ["駅", "walk tour"],
                "defaultLanguage": "ja",
                "defaultAudioLanguage": "ja-JP",
                "localized": {"title": "translation"},
                "publishedAt": "2025-01-01T00:00:00Z"
            },
            "status": {"privacyStatus": "public", "uploadStatus": "processed"}
        })
    }

    fn entry(position: usize, index: usize) -> Value {
        json!({
            "id": format!("entry-{position}"),
            "snippet": {
                "position": position,
                "title": format!("Playlist entry {index}"),
                "resourceId": { "videoId": format!("video-{index}") }
            }
        })
    }

    fn query(request: &Request, key: &str) -> String {
        request
            .url
            .query_pairs()
            .find(|(name, _)| name == key)
            .unwrap()
            .1
            .into_owned()
    }

    #[test]
    fn owned_playlists_follow_all_pages_and_keep_same_title_ids() {
        let named = |id: &str| json!({"id": id, "snippet": {"title": "同じ名前"}});
        let requests = with_mock_api(
            vec![
                (
                    200,
                    json!({"items": [named("PL_a")], "nextPageToken": "page+/="}),
                ),
                (200, json!({"items": [named("PL_a"), named("PL_b")]})),
            ],
            |api| {
                let playlists = tauri::async_runtime::block_on(api.owned_playlists()).unwrap();
                assert_eq!(playlists.len(), 2);
                assert_eq!(playlists[0].id, "PL_a");
                assert_eq!(playlists[1].id, "PL_b");
                assert!(playlists.iter().all(|choice| choice.title == "同じ名前"));
            },
        );
        for request in &requests {
            assert_eq!(request.method, "GET");
            assert_eq!(request.url.path(), "/playlists");
            assert_eq!(query(request, "mine"), "true");
            assert_eq!(query(request, "part"), "snippet");
            assert_eq!(query(request, "maxResults"), "50");
            assert_eq!(request.headers["authorization"], "Bearer test-token");
        }
        assert!(
            !requests[0]
                .url
                .query_pairs()
                .any(|(key, _)| key == "pageToken")
        );
        assert_eq!(query(&requests[1], "pageToken"), "page+/=");
    }

    #[test]
    fn owned_playlists_reject_repeated_page_tokens() {
        with_mock_api(
            vec![(200, json!({"nextPageToken": "repeated"})); 2],
            |api| {
                assert!(tauri::async_runtime::block_on(api.owned_playlists()).is_err());
            },
        );
    }

    #[test]
    fn playlist_deletion_requires_an_explicit_playlist_not_found_response() {
        let error = |reason| json!({"error": {"errors": [{"reason": reason}]}});
        let ambiguous =
            json!({"error":{"errors":[{"reason":"playlistNotFound"},{"reason":"forbidden"}]}});
        for (status, body, expected) in [
            (404, error("playlistNotFound"), Some(true)),
            (200, json!({"items": []}), Some(false)),
            (403, error("playlistItemsNotAccessible"), Some(false)),
            (404, error("videoNotFound"), Some(false)),
            (404, json!({}), Some(false)),
            (404, ambiguous, Some(false)),
            (401, error("playlistNotFound"), None),
            (403, error("quotaExceeded"), None),
            (503, error("playlistNotFound"), None),
        ] {
            let requests = with_mock_api(vec![(status, body)], |api| {
                let result = tauri::async_runtime::block_on(api.confirm_playlist_deleted("PL_a"));
                assert_eq!(result.ok(), expected);
            });
            let request = &requests[0];
            assert_eq!(request.method, "GET");
            assert_eq!(request.url.path(), "/playlistItems");
            assert_eq!(query(request, "playlistId"), "PL_a");
            assert_eq!(query(request, "part"), "id");
            assert_eq!(query(request, "maxResults"), "1");
            assert_eq!(request.headers["authorization"], "Bearer test-token");
        }
    }

    #[test]
    fn playlist_reads_all_pages_and_restores_order_with_unavailable_entries() {
        let first_page: Vec<_> = (1..=50).map(|index| entry(index, index)).collect();
        let mut videos: Vec<_> = (0..50)
            .map(|index| {
                video(
                    &format!("video-{index}"),
                    "mine",
                    &format!("Video {index}"),
                    "",
                )
            })
            .collect();
        videos[0]["snippet"]["channelId"] = json!("other");
        videos[1]["status"]["privacyStatus"] = json!("unlisted");
        videos[2]["snippet"]["liveBroadcastContent"] = json!("upcoming");
        videos[3]["snippet"]["liveBroadcastContent"] = json!("live");
        videos[4]["liveStreamingDetails"] = json!({"actualEndTime": "2025-01-01T00:30:00Z"});
        videos.reverse();
        let requests = with_mock_api(
            vec![
                (200, json!({"items": first_page, "nextPageToken": "second"})),
                (
                    200,
                    json!({"items": [
                        entry(0, 0),
                        entry(51, 0),
                        {"id": "missing", "snippet": {"position": 52, "title": "Private item"}, "contentDetails": {"videoId": "hidden"}, "status": {"privacyStatus": "private"}},
                        {"id": "missing-id", "snippet": {"position": 53, "title": "Missing ID"}}
                    ]}),
                ),
                (200, json!({"items": videos})),
                (
                    404,
                    json!({"error": {"errors": [{"reason": "videoNotFound"}]}}),
                ),
                (
                    200,
                    json!({"items": [video("video-50", "mine", "Video 50", "")]}),
                ),
                (
                    404,
                    json!({"error": {"errors": [{"reason": "videoNotFound"}]}}),
                ),
            ],
            |api| {
                let playlist =
                    tauri::async_runtime::block_on(api.read_playlist("mine", "PL_list".to_owned()))
                        .unwrap();
                let items = playlist.items;
                assert_eq!(items.len(), 54);
                assert_eq!(items[0].entry_id, "entry-0");
                assert_eq!(items[0].metadata.title, "Video 0");
                assert_eq!(items[0].unavailable_reason, Some(FOREIGN_VIDEO));
                assert_eq!(items[0].privacy, Privacy::Public);
                assert_eq!(items[1].privacy, Privacy::Unlisted);
                assert_eq!(items[1].unavailable_reason, None);
                assert_eq!(items[2].live, BroadcastState::Upcoming);
                assert_eq!(items[3].live, BroadcastState::Live);
                assert_eq!(items[4].live, BroadcastState::Ended);
                assert_eq!(items[50].metadata.title, "Video 50");
                assert_eq!(items[51].video_id, items[0].video_id);
                assert_eq!(items[52].metadata.title, "Private item");
                assert_eq!(items[52].privacy, Privacy::Private);
                assert_eq!(items[52].live, BroadcastState::Unknown);
                assert!(items[52].unavailable_reason.unwrap().contains("非公開"));
                assert!(items[53].video_id.is_none());
                assert!(items[53].unavailable_reason.is_some());
            },
        );
        assert_eq!(requests[0].url.path(), "/playlistItems");
        assert_eq!(query(&requests[0], "playlistId"), "PL_list");
        assert_eq!(query(&requests[0], "maxResults"), "50");
        assert_eq!(query(&requests[1], "pageToken"), "second");
        assert_eq!(requests[2].url.path(), "/videos");
        assert_eq!(query(&requests[2], "id").split(',').count(), 50);
        assert_eq!(query(&requests[3], "id"), "video-50,hidden");
        assert_eq!(query(&requests[4], "id"), "video-50");
        assert_eq!(query(&requests[5], "id"), "hidden");
    }

    #[test]
    fn unavailable_videos_keep_known_private_or_unlisted_status() {
        for (reported, expected) in [
            ("public", Privacy::Unknown),
            ("unlisted", Privacy::Unlisted),
            ("private", Privacy::Private),
        ] {
            let mut fixture = entry(0, 0);
            fixture["status"] = json!({ "privacyStatus": reported });
            let entry: PlaylistResource = serde_json::from_value(fixture).unwrap();
            let item = entry.into_item(&HashMap::new(), "mine");
            assert_eq!(item.privacy, expected);
            assert_eq!(item.live, BroadcastState::Unknown);
            assert!(item.unavailable_reason.is_some());
        }
    }

    #[test]
    fn video_urls_only_open_watch_or_studio_for_one_id() {
        assert_eq!(
            video_url("a_b-c", false).unwrap(),
            "https://www.youtube.com/watch?v=a_b-c"
        );
        assert_eq!(
            video_url("d_e-f", true).unwrap(),
            "https://studio.youtube.com/video/d_e-f/edit"
        );
        for invalid in ["", "..", "a,b", "a&list=b", "a/edit", "https://example.com"] {
            assert!(video_url(invalid, false).is_err());
            assert!(video_url(invalid, true).is_err());
        }
    }

    #[test]
    fn refresh_reads_only_the_requested_owned_video_with_live_details() {
        let mut latest = video("abc", "mine", "最新", "本文");
        latest["status"]["privacyStatus"] = json!("unlisted");
        latest["liveStreamingDetails"] = json!({"actualEndTime": "2025-01-01T00:30:00Z"});
        let requests = with_mock_api(
            vec![
                (200, json!({"items": [latest]})),
                (200, json!({"items": [video("abc", "other", "", "")]})),
                (200, json!({"items": [video("xyz", "mine", "", "")]})),
                (503, json!({})),
            ],
            |api| {
                tauri::async_runtime::block_on(async {
                    let result = api.refresh_video("mine", "abc").await.unwrap();
                    assert_eq!(result.metadata, metadata("最新", "本文"));
                    assert_eq!(result.privacy, Privacy::Unlisted);
                    assert_eq!(result.live, BroadcastState::Ended);
                    for _ in 0..3 {
                        assert!(api.refresh_video("mine", "abc").await.is_err());
                    }
                });
            },
        );
        for request in requests {
            assert_eq!(request.method, "GET");
            assert_eq!(request.url.path(), "/videos");
            assert_eq!(query(&request, "id"), "abc");
            assert_eq!(
                query(&request, "part"),
                "snippet,status,liveStreamingDetails"
            );
        }
    }

    #[test]
    fn update_sends_only_snippet_and_preserves_current_non_target_fields() {
        let expected = metadata("Old", "00:00 Start");
        let draft = metadata("Updated", "");
        let requests = with_mock_api(
            vec![
                (
                    200,
                    json!({"items": [video("abc", "mine", &expected.title, &expected.description)]}),
                ),
                (200, video("abc", "mine", &draft.title, &draft.description)),
            ],
            |api| {
                let result = tauri::async_runtime::block_on(
                    api.update_video("mine", "abc", &expected, &draft, false),
                )
                .unwrap();
                assert_eq!(
                    result,
                    ApplyResult::Saved {
                        metadata: draft.clone()
                    }
                );
            },
        );
        assert_eq!(requests[0].method, "GET");
        assert_eq!(query(&requests[0], "id"), "abc");
        let put = &requests[1];
        assert_eq!(put.method, "PUT");
        assert_eq!(query(put, "part"), "snippet");
        assert_eq!(put.headers["if-match"], "\"rev-1\"");
        assert_eq!(put.headers["authorization"], "Bearer test-token");
        assert_eq!(
            serde_json::from_slice::<Value>(&put.body).unwrap(),
            json!({
                "id": "abc",
                "snippet": {
                    "title": "Updated",
                    "description": "",
                    "categoryId": "22",
                    "tags": ["駅", "walk tour"],
                    "defaultLanguage": "ja",
                    "defaultAudioLanguage": "ja-JP"
                }
            })
        );
    }

    #[test]
    fn individual_apply_does_not_write_an_unchanged_description() {
        let expected = metadata("Title", "Same");
        let mut current = video("abc", "mine", "Title", "Same");
        current["snippet"]["defaultAudioLanguage"] = json!("zxx");
        let requests = with_mock_api(vec![(200, json!({"items": [current]}))], |api| {
            let result = tauri::async_runtime::block_on(
                api.update_video("mine", "abc", &expected, &expected, true),
            )
            .unwrap();
            assert_eq!(
                result,
                ApplyResult::Saved {
                    metadata: expected.clone()
                }
            );
        });
        assert_eq!(requests[0].method, "GET");
    }

    #[test]
    fn only_zxx_uses_the_current_text_language_when_applying_metadata() {
        let expected = metadata("Title", "Old");
        let draft = metadata("Title", "Edited");
        for (individual, audio, text, sent) in [
            (true, Some("zxx"), "ja", Some("ja")),
            (false, Some("zxx"), "pt-BR", Some("pt-BR")),
            (true, Some("en-US"), "ja", Some("en-US")),
            (true, None, "ja", None),
        ] {
            let mut current = video("abc", "mine", "Title", "Old");
            current["snippet"]["defaultLanguage"] = json!(text);
            current["snippet"]["defaultAudioLanguage"] = json!(audio);
            let mut saved = current.clone();
            saved["snippet"]["description"] = json!("Edited");
            saved["snippet"]["defaultAudioLanguage"] = json!(sent);
            let requests = with_mock_api(
                vec![(200, json!({"items": [current]})), (200, saved)],
                |api| {
                    let result = tauri::async_runtime::block_on(
                        api.update_video("mine", "abc", &expected, &draft, individual),
                    )
                    .unwrap();
                    assert_eq!(
                        result,
                        ApplyResult::Saved {
                            metadata: draft.clone()
                        }
                    );
                },
            );
            assert_eq!(requests[0].method, "GET");
            let put = &requests[1];
            assert_eq!(put.method, "PUT");
            assert_eq!(query(put, "part"), "snippet");
            assert_eq!(put.headers["if-match"], "\"rev-1\"");
            let mut payload = json!({
                "id": "abc",
                "snippet": {
                    "title": "Title", "description": "Edited", "categoryId": "22",
                    "tags": ["駅", "walk tour"], "defaultLanguage": text
                }
            });
            if let Some(language) = sent {
                payload["snippet"]["defaultAudioLanguage"] = json!(language);
            }
            assert_eq!(serde_json::from_slice::<Value>(&put.body).unwrap(), payload);
        }
    }

    #[test]
    fn zxx_without_a_usable_text_language_stops_before_writing() {
        for text in [None, Some("  "), Some("zxx")] {
            let mut current = video("abc", "mine", "Title", "Old");
            current["snippet"]["defaultAudioLanguage"] = json!("zxx");
            current["snippet"]["defaultLanguage"] = json!(text);
            let requests = with_mock_api(vec![(200, json!({"items": [current]}))], |api| {
                let error = tauri::async_runtime::block_on(api.update_video(
                    "mine",
                    "abc",
                    &metadata("Title", "Old"),
                    &metadata("Title", "Edited"),
                    true,
                ))
                .unwrap_err();
                assert!(error.message().contains("タイトルと説明の言語"));
            });
            assert_eq!(requests[0].method, "GET");
        }
    }

    #[test]
    fn zxx_fallback_does_not_mask_more_specific_errors() {
        let expected = metadata("Title", "Old");
        let draft = metadata("Title", "Edited");
        let mut current = video("abc", "mine", "Title", "Old");
        current["snippet"]["defaultAudioLanguage"] = json!("zxx");
        let read = json!({"items": [current]});
        with_mock_api(
            vec![
                (200, read.clone()),
                (
                    400,
                    json!({"error": {"errors": [
                        {"reason": "invalidDescription"},
                        {"reason": "invalidVideoMetadata", "location": "body"}
                    ]}}),
                ),
                (200, read),
                (
                    400,
                    json!({"error": {"errors": [
                        {"reason": "invalidVideoMetadata", "location": "snippet.defaultLanguage"}
                    ]}}),
                ),
            ],
            |api| {
                tauri::async_runtime::block_on(async {
                    let first = api
                        .update_video("mine", "abc", &expected, &draft, true)
                        .await
                        .unwrap_err();
                    assert!(first.message().contains("概要欄"));
                    let second = api
                        .update_video("mine", "abc", &expected, &draft, true)
                        .await
                        .unwrap_err();
                    assert!(!second.message().contains("音声言語"));
                });
            },
        );
    }

    #[test]
    fn individual_apply_stops_at_a_rejected_read_or_write_without_replaying_it() {
        let expected = metadata("Title", "Old");
        let draft = metadata("Title", "Edited");
        let rejected = json!({"error": {"errors": [
            {"reason": "invalidVideoMetadata", "location": "body"}
        ]}});
        let requests = with_mock_api(
            vec![
                (400, json!({"error": {}})),
                (
                    200,
                    json!({"items": [video("abc", "mine", "Title", "Old")]}),
                ),
                (400, rejected),
            ],
            |api| {
                tauri::async_runtime::block_on(async {
                    for _ in 0..2 {
                        let error = api
                            .update_video("mine", "abc", &expected, &draft, true)
                            .await
                            .unwrap_err();
                        assert!(error.message().contains("HTTP 400"));
                        assert!(!error.message().contains("音声言語"));
                    }
                });
            },
        );
        assert_eq!(
            requests
                .iter()
                .map(|r| r.method.as_str())
                .collect::<Vec<_>>(),
            ["GET", "GET", "PUT"]
        );
        assert_eq!(query(&requests[1], "part"), "snippet,status");
        assert_eq!(requests[2].headers["if-match"], "\"rev-1\"");
        assert_eq!(query(&requests[2], "part"), "snippet");
    }

    #[test]
    fn update_skips_conflicts_unchanged_retries_and_foreign_videos() {
        let expected = metadata("Old", "");
        let draft = metadata("Draft", "");
        let requests = with_mock_api(
            vec![
                (
                    200,
                    json!({"items": [video("abc", "mine", "Edited in Studio", "")]}),
                ),
                (200, json!({"items": [video("abc", "mine", "Draft", "")]})),
                (200, json!({"items": [video("abc", "other", "Old", "")]})),
            ],
            |api| {
                tauri::async_runtime::block_on(async {
                    let stale = api
                        .update_video("mine", "abc", &expected, &draft, false)
                        .await
                        .unwrap();
                    assert_eq!(
                        stale,
                        ApplyResult::Conflict {
                            metadata: metadata("Edited in Studio", "")
                        }
                    );
                    let retry = api
                        .update_video("mine", "abc", &expected, &draft, false)
                        .await
                        .unwrap();
                    assert_eq!(
                        retry,
                        ApplyResult::Saved {
                            metadata: draft.clone()
                        }
                    );
                    let foreign = api
                        .update_video("mine", "abc", &expected, &draft, false)
                        .await
                        .unwrap_err();
                    assert_eq!(foreign.message(), FOREIGN_VIDEO);
                });
            },
        );
        assert!(requests.iter().all(|request| request.method == "GET"));
    }

    #[test]
    fn individual_apply_requires_reconfirmation_even_if_new_metadata_matches_the_draft() {
        let expected = metadata("Old", "");
        let draft = metadata("Draft", "");
        let current = json!({"items": [video("abc", "mine", "Draft", "")]});
        let requests = with_mock_api(
            vec![
                (200, current.clone()),
                (200, json!({"items": [video("abc", "mine", "Old", "")]})),
                (412, json!({})),
                (200, current),
                (503, json!({})),
            ],
            |api| {
                tauri::async_runtime::block_on(async {
                    for _ in 0..2 {
                        let result = api
                            .update_video("mine", "abc", &expected, &draft, true)
                            .await
                            .unwrap();
                        assert_eq!(
                            result,
                            ApplyResult::Conflict {
                                metadata: draft.clone()
                            }
                        );
                    }
                    assert!(
                        api.update_video("mine", "abc", &expected, &draft, true)
                            .await
                            .is_err()
                    );
                });
            },
        );
        assert_eq!(
            requests
                .iter()
                .map(|request| request.method.as_str())
                .collect::<Vec<_>>(),
            ["GET", "GET", "PUT", "GET", "GET"]
        );
    }

    #[test]
    fn precondition_failure_returns_latest_metadata_without_retrying_put() {
        let expected = metadata("Old", "");
        let draft = metadata("Draft", "");
        let latest = metadata("Old", "Edited while saving");
        let requests = with_mock_api(
            vec![
                (
                    200,
                    json!({"items": [video("abc", "mine", &expected.title, &expected.description)]}),
                ),
                (
                    412,
                    json!({"error": {"errors": [{"reason": "conditionNotMet"}]}}),
                ),
                (
                    200,
                    json!({"items": [video("abc", "mine", &latest.title, &latest.description)]}),
                ),
            ],
            |api| {
                let result = tauri::async_runtime::block_on(
                    api.update_video("mine", "abc", &expected, &draft, false),
                )
                .unwrap();
                assert_eq!(result, ApplyResult::Conflict { metadata: latest });
            },
        );
        assert_eq!(
            requests
                .iter()
                .map(|request| request.method.as_str())
                .collect::<Vec<_>>(),
            ["GET", "PUT", "GET"]
        );
    }

    #[test]
    fn if_match_uses_strong_entity_tags_without_wildcard() {
        assert_eq!(if_match_value("abc/123").as_deref(), Some("\"abc/123\""));
        assert_eq!(
            if_match_value("\"abc/123\"").as_deref(),
            Some("\"abc/123\"")
        );
        assert_eq!(if_match_value("W/\"abc/123\""), None);
        assert_eq!(if_match_value("\"abc/123"), None);
        assert_eq!(if_match_value("").as_deref(), None);
    }
}
