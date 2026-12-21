//! Only compiled into opt-in builds. Never print request data or API-provided text.
use std::io::{self, Write};

use reqwest::{Response, StatusCode};
use serde_json::Value;

// Only retain known API identifiers. Even a reason or location can contain user data.
const REASONS: &[&str] = &[
    "badRequest",
    "invalid",
    "invalidParameter",
    "invalidFilters",
    "invalidPart",
    "invalidRequest",
    "invalidMetadata",
    "invalidMine",
    "mfkWrite",
    "unsupportedLanguageCode",
    "badContent",
    "unsupportedContent",
    "invalidVideoId",
    "requestTooLarge",
    "incompatibleParameters",
    "missingRequiredParameter",
    "required",
    "unexpectedParameter",
    "unexpectedPart",
    "unknownPart",
    "invalidValue",
    "invalidArgument",
    "parseError",
    "defaultLanguageNotSet",
    "invalidCategoryId",
    "invalidDescription",
    "invalidPublishAt",
    "invalidRecordingDetails",
    "invalidTags",
    "invalidTitle",
    "invalidVideoMetadata",
    "invalidLanguage",
    "invalidDefaultLanguage",
    "invalidDefaultAudioLanguage",
    "UPDATE_TITLE_NOT_ALLOWED_DURING_TEST_AND_COMPARE",
    "failedPrecondition",
    "conditionNotMet",
    "conflict",
    "forbidden",
    "forbiddenLicenseSetting",
    "forbiddenPrivacySetting",
    "insufficientPermissions",
    "videoNotFound",
    "videoChartNotFound",
    "authError",
    "unauthorized",
    "accessNotConfigured",
    "serviceDisabled",
    "quotaExceeded",
    "dailyLimitExceeded",
    "rateLimitExceeded",
    "backendError",
    "INVALID_ARGUMENT",
    "FAILED_PRECONDITION",
    "PERMISSION_DENIED",
    "UNAUTHENTICATED",
    "NOT_FOUND",
];
const FIELDS: &[&str] = &[
    "id",
    "part",
    "body",
    "video",
    "snippet",
    "title",
    "description",
    "categoryId",
    "tags",
    "defaultLanguage",
    "defaultAudioLanguage",
    "localizations",
    "status",
    "snippet.title",
    "snippet.description",
    "snippet.categoryId",
    "snippet.tags",
    "snippet.defaultLanguage",
    "snippet.defaultAudioLanguage",
    "snippet.category_id",
    "snippet.default_language",
    "snippet.default_audio_language",
    "If-Match",
];

fn known(name: &str, allowed: &[&'static str]) -> &'static str {
    allowed
        .iter()
        .copied()
        .find(|&key| key == name)
        .unwrap_or("unknown")
}

fn field(value: &Value) -> &'static str {
    let name = value.as_str().unwrap_or_default();
    let name = name.strip_prefix("video.").unwrap_or(name);
    known(name, FIELDS)
}

fn report(out: &mut impl Write, method: &str, status: StatusCode, body: &[u8]) -> io::Result<()> {
    let prefix = format!("apply {method} HTTP {}", status.as_u16());
    if status.is_success() {
        return writeln!(out, "{prefix}");
    }
    let response = serde_json::from_slice::<Value>(body).unwrap_or_default();
    let error = &response["error"];
    let status_name = known(error["status"].as_str().unwrap_or_default(), REASONS);
    let prefix = if status_name == "unknown" {
        prefix
    } else {
        format!("{prefix} status={status_name}")
    };
    let mut reported = false;
    for key in ["errors", "details"] {
        for entry in error[key].as_array().into_iter().flatten() {
            let reason = known(entry["reason"].as_str().unwrap_or_default(), REASONS);
            if !entry["reason"].is_null() || !entry["location"].is_null() {
                writeln!(
                    out,
                    "{prefix} reason={reason} field={}",
                    field(&entry["location"])
                )?;
                reported = true;
            }
            for violation in entry["fieldViolations"].as_array().into_iter().flatten() {
                writeln!(
                    out,
                    "{prefix} reason={reason} field={}",
                    field(&violation["field"])
                )?;
                reported = true;
            }
        }
    }
    if !reported {
        writeln!(out, "{prefix} reason=unknown field=unknown")?;
    }
    Ok(())
}

// Error bodies are single-use. Give the existing error and conflict handlers the
// same status and bytes, including when the body cannot be read or decoded.
pub(super) async fn observe(method: &'static str, response: Response) -> Response {
    let status = response.status();
    if status.is_success() {
        let _ = report(&mut io::stdout().lock(), method, status, &[]);
        return response;
    }
    let bytes = response.bytes().await.unwrap_or_default();
    let _ = report(&mut io::stdout().lock(), method, status, &bytes);
    let mut replay = axum::http::Response::new(bytes);
    *replay.status_mut() = status;
    replay.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn output(body: &[u8]) -> String {
        let mut out = Vec::new();
        report(&mut out, "videos.update", StatusCode::BAD_REQUEST, body).unwrap();
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn logs_only_recognized_codes_and_fields_from_structured_errors() {
        let error = json!({"error": {
            "message": "private",
            "status": "INVALID_ARGUMENT",
            "errors": [
                {"reason": "invalidCategoryId", "location": "video.snippet.categoryId"},
                {"reason": "private", "location": "snippet.title\nprivate"},
                {"location": "snippet.description"}
            ],
            "details": [
                {"reason": "invalidVideoMetadata", "metadata": {"value": "private"}},
                {"fieldViolations": [{"field": "snippet.default_language", "description": "private"}]}
            ]
        }});
        assert_eq!(
            output(&serde_json::to_vec(&error).unwrap()),
            concat!(
                "apply videos.update HTTP 400 status=INVALID_ARGUMENT reason=invalidCategoryId field=snippet.categoryId\n",
                "apply videos.update HTTP 400 status=INVALID_ARGUMENT reason=unknown field=unknown\n",
                "apply videos.update HTTP 400 status=INVALID_ARGUMENT reason=unknown field=snippet.description\n",
                "apply videos.update HTTP 400 status=INVALID_ARGUMENT reason=invalidVideoMetadata field=unknown\n",
                "apply videos.update HTTP 400 status=INVALID_ARGUMENT reason=unknown field=snippet.default_language\n"
            )
        );
    }

    #[test]
    fn does_not_infer_reasons_from_text_or_unreadable_bodies() {
        for body in [
            "",
            "private",
            r#"{"error":{"message":"invalidTags","status":"private"}}"#,
        ] {
            assert_eq!(
                output(body.as_bytes()),
                "apply videos.update HTTP 400 reason=unknown field=unknown\n"
            );
        }
        let mut out = Vec::new();
        report(&mut out, "videos.list", StatusCode::OK, b"private").unwrap();
        assert_eq!(out, b"apply videos.list HTTP 200\n");
    }
}
