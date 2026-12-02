//! Strict client and verifier for the `sonar.track@1/1` artifact protocol.

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fmt;
use std::time::Duration;

use crate::decode::BLOB_LEN;
use crate::index::TrackMeta;

pub const STREAM: &str = "sonar.track";
pub const STREAM_VERSION: u32 = 1;
pub const FORMAT_VERSION: u32 = 1;
pub const CONTRACT: &str = "sonar.track@1/1";
pub const EMPTY_DIGEST: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug)]
struct ArtifactHttpStatusError {
    body: String,
    code: Option<String>,
    status: reqwest::StatusCode,
}

impl fmt::Display for ArtifactHttpStatusError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "artifact API returned {}: {}",
            self.status, self.body
        )
    }
}

impl std::error::Error for ArtifactHttpStatusError {}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SonarPayload {
    pub anchored: bool,
    pub bpm: Option<f64>,
    pub certified: bool,
    pub dismissed: bool,
    #[serde(rename = "durationMs")]
    pub duration_ms: Option<u32>,
    #[serde(rename = "hasFinding")]
    pub has_finding: bool,
    #[serde(rename = "isDuplicate")]
    pub is_duplicate: bool,
    pub key: Option<String>,
    #[serde(rename = "nearestFindingScore")]
    pub nearest_finding_score: Option<f64>,
}

impl SonarPayload {
    pub fn meta(&self) -> TrackMeta {
        TrackMeta {
            key: self.key.clone(),
            bpm: self.bpm.map(|value| value as f32),
            anchored: self.anchored,
            certified: self.certified,
            has_finding: self.has_finding,
            dismissed: self.dismissed,
            is_duplicate: self.is_duplicate,
            nearest_finding_score: self.nearest_finding_score.map(|value| value as f32),
            duration_ms: self.duration_ms,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contract {
    #[serde(rename = "formatVersion")]
    pub format_version: u32,
    pub stream: String,
    #[serde(rename = "streamVersion")]
    pub stream_version: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RebuildCheckpoint {
    #[serde(rename = "completedAt")]
    pub completed_at: Option<String>,
    #[serde(rename = "consumerDigest")]
    pub consumer_digest: String,
    #[serde(rename = "consumerItemCount")]
    pub consumer_item_count: u64,
    pub cursor: Option<String>,
    #[serde(rename = "formatVersion")]
    pub format_version: u32,
    pub generation: String,
    #[serde(rename = "snapshotSeq")]
    pub snapshot_seq: u64,
    #[serde(rename = "sourceDigest")]
    pub source_digest: String,
    #[serde(rename = "sourceItemCount")]
    pub source_item_count: u64,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    pub state: String,
    pub stream: String,
    #[serde(rename = "streamVersion")]
    pub stream_version: u32,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConsumerStatus {
    #[serde(rename = "appliedThroughSeq")]
    pub applied_through_seq: Option<u64>,
    #[serde(rename = "checkpointedAt")]
    pub checkpointed_at: Option<String>,
    #[serde(rename = "compactionBarrier")]
    pub compaction_barrier: Option<u64>,
    #[serde(rename = "consumerId")]
    pub consumer_id: String,
    pub contracts: Vec<Contract>,
    #[serde(rename = "earliestSeq")]
    pub earliest_seq: Option<u64>,
    #[serde(rename = "headSeq")]
    pub head_seq: u64,
    pub rebuilds: Vec<RebuildCheckpoint>,
    #[serde(rename = "registeredAt")]
    pub registered_at: String,
    pub state: String,
    #[serde(rename = "stateChangedAt")]
    pub state_changed_at: String,
    #[serde(rename = "snapshotSeq")]
    pub snapshot_seq: Option<u64>,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsumerResponse {
    consumer: ConsumerStatus,
    ok: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckpointResponse {
    checkpoint: RebuildCheckpoint,
    ok: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChangeEvent {
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "formatRegistered")]
    pub format_registered: bool,
    #[serde(rename = "formatVersion")]
    pub format_version: u32,
    pub operation: String,
    #[serde(rename = "payloadBlobBase64")]
    pub payload_blob_base64: Option<String>,
    #[serde(rename = "payloadDigest")]
    pub payload_digest: String,
    #[serde(rename = "payloadJson")]
    pub payload_json: String,
    pub producer: String,
    pub revision: u64,
    pub seq: u64,
    pub stream: String,
    #[serde(rename = "streamVersion")]
    pub stream_version: u32,
    #[serde(rename = "subjectId")]
    pub subject_id: String,
    #[serde(rename = "subjectType")]
    pub subject_type: String,
    #[serde(rename = "supportedByConsumer")]
    pub supported_by_consumer: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChangePage {
    #[serde(rename = "batchDigest")]
    pub batch_digest: String,
    #[serde(rename = "consumerId")]
    pub consumer_id: String,
    pub events: Vec<ChangeEvent>,
    #[serde(rename = "fromSeq")]
    pub from_seq: u64,
    #[serde(rename = "hasMore")]
    pub has_more: bool,
    #[serde(rename = "headSeq")]
    pub head_seq: u64,
    pub ok: bool,
    #[serde(rename = "throughSeq")]
    pub through_seq: u64,
}

#[derive(Clone, Debug)]
pub enum ValidatedOperation {
    Upsert {
        blob: Vec<u8>,
        payload: SonarPayload,
    },
    Delete,
    Skip,
}

#[derive(Clone, Debug)]
pub struct ValidatedEvent {
    pub operation: ValidatedOperation,
    pub payload_digest: String,
    pub revision: u64,
    pub seq: u64,
    pub subject_id: String,
}

#[derive(Clone, Debug)]
pub struct ValidatedBatch {
    pub batch_digest: String,
    pub events: Vec<ValidatedEvent>,
    pub from_seq: u64,
    pub head_seq: u64,
    pub through_seq: u64,
}

pub(crate) fn centroid_digest(id: &str, blob: &[u8]) -> String {
    let id_len = u64::try_from(id.len()).unwrap_or(u64::MAX).to_be_bytes();
    let blob_len = u64::try_from(blob.len()).unwrap_or(u64::MAX).to_be_bytes();
    sha256_hex(&[&id_len, id.as_bytes(), &blob_len, blob])
}

pub fn sha256_hex(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    format!("{:x}", hasher.finalize())
}

pub fn extend_digest(previous: &str, items: &[String]) -> Result<String> {
    if items.is_empty() {
        return Ok(previous.to_string());
    }
    let previous = decode_hex(previous)?;
    let mut owned = Vec::with_capacity(items.len());
    for item in items {
        owned.push(decode_hex(item)?);
    }
    let mut hasher = Sha256::new();
    hasher.update(previous);
    for item in owned {
        hasher.update(item);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn decode_hex(value: &str) -> Result<Vec<u8>> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        bail!("invalid lowercase SHA-256 digest");
    }
    (0..value.len())
        .step_by(2)
        .map(|offset| u8::from_str_radix(&value[offset..offset + 2], 16).context("digest hex"))
        .collect()
}

pub(crate) fn event_digest(event: &ChangeEvent, blob: &[u8]) -> Result<String> {
    let envelope = json!({
        "createdAt": event.created_at,
        "formatVersion": event.format_version,
        "operation": event.operation,
        "payloadJson": event.payload_json,
        "producer": event.producer,
        "revision": event.revision,
        "seq": event.seq,
        "stream": event.stream,
        "streamVersion": event.stream_version,
        "subjectId": event.subject_id,
        "subjectType": event.subject_type,
    });
    let header = serde_json::to_vec(&envelope).context("serializing artifact digest envelope")?;
    let length = u64::try_from(blob.len())
        .context("artifact blob length overflow")?
        .to_be_bytes();
    Ok(sha256_hex(&[&header, &length, blob]))
}

pub fn snapshot_item_digest(subject_id: &str, payload_json: &str, blob: &[u8]) -> Result<String> {
    let envelope = json!({
        "formatVersion": FORMAT_VERSION,
        "operation": "upsert",
        "payloadJson": payload_json,
        "stream": STREAM,
        "streamVersion": STREAM_VERSION,
        "subjectId": subject_id,
        "subjectType": "track",
    });
    let header = serde_json::to_vec(&envelope).context("serializing snapshot digest envelope")?;
    let length = u64::try_from(blob.len())
        .context("snapshot blob length overflow")?
        .to_be_bytes();
    Ok(sha256_hex(&[&header, &length, blob]))
}

pub fn validate_change_page(
    page: ChangePage,
    consumer_id: &str,
    checkpoint: u64,
) -> Result<ValidatedBatch> {
    if !page.ok || page.consumer_id != consumer_id || page.from_seq != checkpoint {
        bail!("artifact change page identity/checkpoint mismatch");
    }
    if page.events.len() > 500 {
        bail!("artifact change batch exceeds 500 events");
    }
    if page.has_more && page.events.is_empty() {
        bail!("artifact change page claims more events after an empty page");
    }
    let expected_through = page.events.last().map_or(checkpoint, |event| event.seq);
    if page.through_seq != expected_through || page.head_seq < page.through_seq {
        bail!("artifact change page boundary mismatch");
    }

    let mut previous_seq = checkpoint;
    let mut digests = Vec::with_capacity(page.events.len());
    let mut validated = Vec::with_capacity(page.events.len());
    for event in page.events {
        if event.seq <= previous_seq {
            bail!("artifact change sequence is not strictly increasing");
        }
        previous_seq = event.seq;
        if !event.format_registered {
            bail!("artifact event uses an unknown registered format");
        }
        if event.format_version == 0
            || event.stream_version == 0
            || event.revision == 0
            || event.stream.is_empty()
            || event.stream.len() > 128
            || event.subject_id.is_empty()
            || event.subject_id.len() > 1_024
            || event.subject_type.is_empty()
            || event.subject_type.len() > 128
            || event.payload_json.len() > 256 * 1_024
            || !matches!(event.operation.as_str(), "delete" | "upsert")
        {
            bail!("artifact event violates the protocol bounds");
        }
        if event.supported_by_consumer != (event.stream == STREAM) {
            bail!("artifact event support marker disagrees with the consumer contract");
        }
        let blob = match event.payload_blob_base64.as_deref() {
            Some(encoded) if encoded.len() <= 6_000 => STANDARD
                .decode(encoded)
                .context("decoding artifact vector base64")?,
            Some(_) => bail!("artifact vector base64 exceeds the protocol bound"),
            None => Vec::new(),
        };
        let digest = event_digest(&event, &blob)?;
        if digest != event.payload_digest {
            bail!("artifact event payload digest mismatch");
        }
        digests.push(digest.clone());

        let operation = if event.stream == STREAM {
            if !event.supported_by_consumer
                || event.stream_version != STREAM_VERSION
                || event.format_version != FORMAT_VERSION
                || event.subject_type != "track"
            {
                bail!("incompatible sonar.track artifact event");
            }
            match event.operation.as_str() {
                "delete" if event.payload_json == "{}" && blob.is_empty() => {
                    ValidatedOperation::Delete
                }
                "upsert" if blob.len() == BLOB_LEN => {
                    let payload: SonarPayload = serde_json::from_str(&event.payload_json)
                        .context("decoding sonar.track payload JSON")?;
                    for value in [payload.bpm, payload.nearest_finding_score]
                        .into_iter()
                        .flatten()
                    {
                        if !value.is_finite() || f64::from(value as f32) != value {
                            bail!("sonar.track f32 JSON value is not an exact widened f32");
                        }
                    }
                    if canonical_sonar_payload(&payload)? != event.payload_json {
                        bail!("sonar.track payload JSON is not canonical");
                    }
                    ValidatedOperation::Upsert { blob, payload }
                }
                _ => bail!("invalid sonar.track operation/payload shape"),
            }
        } else {
            ValidatedOperation::Skip
        };
        validated.push(ValidatedEvent {
            operation,
            payload_digest: digest,
            revision: event.revision,
            seq: event.seq,
            subject_id: event.subject_id,
        });
    }
    let computed_batch = extend_digest(EMPTY_DIGEST, &digests)?;
    if computed_batch != page.batch_digest {
        bail!("artifact batch digest mismatch");
    }
    Ok(ValidatedBatch {
        batch_digest: page.batch_digest,
        events: validated,
        from_seq: page.from_seq,
        head_seq: page.head_seq,
        through_seq: page.through_seq,
    })
}

#[derive(Clone)]
pub struct ArtifactClient {
    base_url: String,
    client: reqwest::Client,
    consumer_id: String,
}

impl ArtifactClient {
    pub fn consumer_id(&self) -> &str {
        &self.consumer_id
    }

    pub async fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<reqwest::Response> {
        Self::checked(self.client.get(self.url(path)).query(query).send().await?).await
    }

    pub async fn post(&self, path: &str, body: Value) -> Result<reqwest::Response> {
        Self::checked(self.client.post(self.url(path)).json(&body).send().await?).await
    }

    pub fn new(base_url: String, token: &str, consumer_id: String) -> Result<Self> {
        Self::with_timeouts(
            base_url,
            token,
            consumer_id,
            CONNECT_TIMEOUT,
            REQUEST_TIMEOUT,
        )
    }

    fn with_timeouts(
        base_url: String,
        token: &str,
        consumer_id: String,
        connect_timeout: Duration,
        request_timeout: Duration,
    ) -> Result<Self> {
        let mut headers = HeaderMap::new();
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}"))
                .context("invalid artifact API token")?,
        );
        let client = reqwest::Client::builder()
            .default_headers(headers)
            .connect_timeout(connect_timeout)
            .timeout(request_timeout)
            .build()?;
        Ok(Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            client,
            consumer_id,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}/api/v1{}", self.base_url, path)
    }

    async fn checked(response: reqwest::Response) -> Result<reqwest::Response> {
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let body = response.text().await.unwrap_or_default();
        let code = serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|body| body.get("code")?.as_str().map(str::to_owned));
        Err(ArtifactHttpStatusError {
            body: body.chars().take(240).collect(),
            code,
            status,
        }
        .into())
    }

    async fn consumer_response(
        &self,
        response: reqwest::Response,
        operation: &str,
    ) -> Result<ConsumerStatus> {
        let decoded: ConsumerResponse = response.json().await?;
        if !decoded.ok {
            bail!("artifact {operation} response was not ok");
        }
        if decoded.consumer.consumer_id != self.consumer_id {
            bail!("artifact {operation} response belongs to the wrong consumer");
        }
        Ok(decoded.consumer)
    }

    pub fn is_transport_failure(error: &anyhow::Error) -> bool {
        error.chain().any(|cause| {
            cause
                .downcast_ref::<ArtifactHttpStatusError>()
                .is_some_and(|error| {
                    error.status == reqwest::StatusCode::TOO_MANY_REQUESTS
                        || error.status.is_server_error()
                })
                || cause.downcast_ref::<reqwest::Error>().is_some_and(|error| {
                    error.is_connect()
                        || error.is_timeout()
                        || error.is_request()
                        || error.is_body()
                })
        })
    }

    pub fn is_stale_snapshot_page(error: &anyhow::Error) -> bool {
        error.chain().any(|cause| {
            cause
                .downcast_ref::<ArtifactHttpStatusError>()
                .is_some_and(|error| {
                    error.status == reqwest::StatusCode::CONFLICT
                        && error.code.as_deref() == Some("stale_artifact_snapshot_page")
                })
        })
    }

    pub async fn status(&self) -> Result<ConsumerStatus> {
        let response = Self::checked(
            self.client
                .get(self.url(&format!("/admin/artifacts/consumers/{}", self.consumer_id)))
                .send()
                .await?,
        )
        .await?;
        self.consumer_response(response, "status").await
    }

    pub async fn register(&self) -> Result<ConsumerStatus> {
        let response = Self::checked(self.client.post(self.url("/admin/artifacts/consumers")).json(&json!({
            "consumerId": self.consumer_id,
            "contracts": [{"stream": STREAM, "streamVersion": STREAM_VERSION, "formatVersion": FORMAT_VERSION}],
        })).send().await?).await?;
        self.consumer_response(response, "registration").await
    }

    pub async fn checkpoint_rebuild(
        &self,
        generation: &str,
        page_limit: usize,
        page_digest: &str,
        consumer_digest: &str,
        consumer_item_count: u64,
    ) -> Result<RebuildCheckpoint> {
        let response = Self::checked(
            self.client
                .post(self.url(&format!(
                    "/admin/artifacts/consumers/{}/rebuilds/{STREAM}/checkpoint",
                    self.consumer_id
                )))
                .json(&json!({
                    "consumerDigest": consumer_digest,
                    "consumerId": self.consumer_id,
                    "consumerItemCount": consumer_item_count,
                    "generation": generation,
                    "pageDigest": page_digest,
                    "pageLimit": page_limit,
                    "stream": STREAM,
                    "streamVersion": STREAM_VERSION,
                }))
                .send()
                .await?,
        )
        .await?;
        let decoded: CheckpointResponse = response.json().await?;
        if !decoded.ok {
            bail!("artifact rebuild checkpoint response was not ok");
        }
        Ok(decoded.checkpoint)
    }

    pub async fn activate(&self) -> Result<ConsumerStatus> {
        let response = Self::checked(
            self.client
                .post(self.url(&format!(
                    "/admin/artifacts/consumers/{}/activate",
                    self.consumer_id
                )))
                .json(&json!({"consumerId": self.consumer_id}))
                .send()
                .await?,
        )
        .await?;
        self.consumer_response(response, "activation").await
    }

    pub async fn changes(&self, limit: usize) -> Result<ChangePage> {
        self.changes_from(None, limit).await
    }

    pub async fn changes_from(&self, from_seq: Option<u64>, limit: usize) -> Result<ChangePage> {
        let limit_text = limit.to_string();
        let mut query = vec![
            ("consumerId", self.consumer_id.as_str()),
            ("limit", limit_text.as_str()),
        ];
        let from_text = from_seq.map(|value| value.to_string());
        if let Some(from_text) = from_text.as_deref() {
            query.push(("fromSeq", from_text));
        }
        let response = Self::checked(
            self.client
                .get(self.url("/admin/artifacts/changes"))
                .query(&query)
                .send()
                .await?,
        )
        .await?;
        response
            .json()
            .await
            .context("decoding artifact change page")
    }

    pub async fn acknowledge(&self, batch: &ValidatedBatch) -> Result<ConsumerStatus> {
        self.acknowledge_exact(
            &batch.batch_digest,
            batch.events.len(),
            batch.from_seq,
            batch.through_seq,
        )
        .await
    }

    pub async fn acknowledge_exact(
        &self,
        batch_digest: &str,
        event_count: usize,
        from_seq: u64,
        through_seq: u64,
    ) -> Result<ConsumerStatus> {
        let response = Self::checked(
            self.client
                .post(self.url(&format!(
                    "/admin/artifacts/consumers/{}/checkpoint",
                    self.consumer_id
                )))
                .json(&json!({
                    "batchDigest": batch_digest,
                    "consumerId": self.consumer_id,
                    "eventCount": event_count,
                    "fromSeq": from_seq,
                    "throughSeq": through_seq,
                }))
                .send()
                .await?,
        )
        .await?;
        self.consumer_response(response, "acknowledgement").await
    }
}

pub(crate) fn canonical_sonar_payload(payload: &SonarPayload) -> Result<String> {
    serde_json_canonicalizer::to_string(payload).context("serializing canonical sonar payload")
}

pub fn canonical_payload(meta: &TrackMeta) -> Result<String> {
    canonical_sonar_payload(&SonarPayload {
        anchored: meta.anchored,
        bpm: meta.bpm.map(f64::from),
        certified: meta.certified,
        dismissed: meta.dismissed,
        duration_ms: meta.duration_ms,
        has_finding: meta.has_finding,
        is_duplicate: meta.is_duplicate,
        key: meta.key.clone(),
        nearest_finding_score: meta.nearest_finding_score.map(f64::from),
    })
}

pub fn validate_contract(status: &ConsumerStatus) -> Result<()> {
    if status.contracts.len() != 1 {
        bail!("artifact consumer has an unexpected contract count");
    }
    let contract = &status.contracts[0];
    if contract.stream != STREAM
        || contract.stream_version != STREAM_VERSION
        || contract.format_version != FORMAT_VERSION
    {
        bail!("artifact consumer contract is not {CONTRACT}");
    }
    Ok(())
}

pub fn parse_cursor(cursor: Option<&str>) -> Result<Option<String>> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    let mut standard = cursor.replace('-', "+").replace('_', "/");
    while standard.len() % 4 != 0 {
        standard.push('=');
    }
    let bytes = STANDARD
        .decode(standard)
        .context("decoding artifact snapshot cursor")?;
    let value: Value =
        serde_json::from_slice(&bytes).context("decoding artifact snapshot cursor JSON")?;
    let values = value
        .as_array()
        .context("artifact snapshot cursor is not an array")?;
    if values.len() != 1 {
        bail!("artifact snapshot cursor has wrong width");
    }
    let id = values[0]
        .as_str()
        .context("artifact snapshot cursor is not a string")?;
    if id.is_empty() {
        bail!("artifact snapshot cursor is empty");
    }
    Ok(Some(id.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::time::Instant;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CanonicalPayloadFixture {
        expected_digest: String,
        expected_payload_json: String,
        input_bpm: Option<String>,
        input_nearest_finding_score: Option<String>,
        name: String,
        subject_id: String,
    }

    fn canonical_payload_fixtures() -> Vec<CanonicalPayloadFixture> {
        serde_json::from_str(include_str!(
            "../tests/fixtures/canonical-sonar-payloads.json"
        ))
        .unwrap()
    }

    fn wrong_consumer_response() -> Value {
        json!({
            "consumer": {
                "appliedThroughSeq": 3,
                "checkpointedAt": null,
                "compactionBarrier": 2,
                "consumerId": "another-consumer",
                "contracts": [{"formatVersion": 1, "stream": STREAM, "streamVersion": 1}],
                "earliestSeq": null,
                "headSeq": 3,
                "rebuilds": [],
                "registeredAt": "2030-01-01T00:00:00.000Z",
                "snapshotSeq": 3,
                "state": "active",
                "stateChangedAt": "2030-01-01T00:00:00.000Z",
                "updatedAt": "2030-01-01T00:00:00.000Z"
            },
            "ok": true
        })
    }

    fn event(
        seq: u64,
        operation: &str,
        payload_json: String,
        blob: Option<Vec<u8>>,
    ) -> ChangeEvent {
        let mut event = ChangeEvent {
            created_at: "2030-01-02T03:04:05.000Z".into(),
            format_registered: true,
            format_version: 1,
            operation: operation.into(),
            payload_blob_base64: blob.as_ref().map(|bytes| STANDARD.encode(bytes)),
            payload_digest: String::new(),
            payload_json,
            producer: "test".into(),
            revision: seq,
            seq,
            stream: STREAM.into(),
            stream_version: 1,
            subject_id: "track-a".into(),
            subject_type: "track".into(),
            supported_by_consumer: true,
        };
        event.payload_digest = event_digest(&event, blob.as_deref().unwrap_or_default()).unwrap();
        event
    }

    fn page(checkpoint: u64, events: Vec<ChangeEvent>) -> ChangePage {
        let digests = events
            .iter()
            .map(|event| event.payload_digest.clone())
            .collect::<Vec<_>>();
        let through = events.last().map_or(checkpoint, |event| event.seq);
        ChangePage {
            batch_digest: extend_digest(EMPTY_DIGEST, &digests).unwrap(),
            consumer_id: "sonar-test".into(),
            events,
            from_seq: checkpoint,
            has_more: false,
            head_seq: through,
            ok: true,
            through_seq: through,
        }
    }

    fn payload() -> String {
        canonical_payload(&TrackMeta {
            bpm: Some(0.1),
            anchored: true,
            duration_ms: Some(123),
            ..TrackMeta::default()
        })
        .unwrap()
    }

    #[test]
    fn canonical_payload_widens_f32_exactly_like_json_number() {
        assert_eq!(payload(), "{\"anchored\":true,\"bpm\":0.10000000149011612,\"certified\":false,\"dismissed\":false,\"durationMs\":123,\"hasFinding\":false,\"isDuplicate\":false,\"key\":null,\"nearestFindingScore\":null}");
        let blob = vec![0_u8; BLOB_LEN];
        assert_eq!(
            snapshot_item_digest("track-a", &payload(), &blob).unwrap(),
            "e31b2bf1247fcf00fb444df68d62410c6b1dd01c41cf5043785908238c514b9c"
        );
    }

    #[test]
    fn validates_exact_upsert_and_tombstone_bytes() {
        let upsert = event(8, "upsert", payload(), Some(vec![0_u8; BLOB_LEN]));
        let delete = event(9, "delete", "{}".into(), None);
        let batch = validate_change_page(page(7, vec![upsert, delete]), "sonar-test", 7).unwrap();
        assert!(matches!(
            batch.events[0].operation,
            ValidatedOperation::Upsert { .. }
        ));
        assert!(matches!(
            batch.events[1].operation,
            ValidatedOperation::Delete
        ));
    }

    #[test]
    fn accepts_numeric_gaps_but_rejects_ordering_and_payload_corruption() {
        let gap = event(9, "delete", "{}".into(), None);
        assert!(validate_change_page(page(7, vec![gap]), "sonar-test", 7).is_ok());

        let duplicate = event(8, "delete", "{}".into(), None);
        assert!(
            validate_change_page(page(7, vec![duplicate.clone(), duplicate]), "sonar-test", 7)
                .is_err()
        );

        let mut unknown = event(8, "delete", "{}".into(), None);
        unknown.format_registered = false;
        assert!(validate_change_page(page(7, vec![unknown]), "sonar-test", 7).is_err());

        let mut corrupt = event(8, "delete", "{}".into(), None);
        corrupt.payload_digest.replace_range(..2, "00");
        assert!(validate_change_page(page(7, vec![corrupt]), "sonar-test", 7).is_err());

        let noncanonical = event(
            8,
            "upsert",
            format!(" {}", payload()),
            Some(vec![0_u8; BLOB_LEN]),
        );
        assert!(validate_change_page(page(7, vec![noncanonical]), "sonar-test", 7).is_err());

        let mut future = event(8, "delete", "{}".into(), None);
        future.format_version = 2;
        future.payload_digest = event_digest(&future, &[]).unwrap();
        assert!(validate_change_page(page(7, vec![future]), "sonar-test", 7).is_err());
    }

    #[test]
    fn canonical_sonar_numbers_match_the_shared_ecmascript_goldens() {
        let blob = vec![0_u8; BLOB_LEN];
        for fixture in canonical_payload_fixtures() {
            let bpm = fixture
                .input_bpm
                .as_deref()
                .map(str::parse::<f32>)
                .transpose()
                .unwrap();
            let nearest_finding_score = fixture
                .input_nearest_finding_score
                .as_deref()
                .map(str::parse::<f32>)
                .transpose()
                .unwrap();
            let payload_json = canonical_payload(&TrackMeta {
                anchored: true,
                bpm,
                duration_ms: Some(123),
                nearest_finding_score,
                ..TrackMeta::default()
            })
            .unwrap();

            assert_eq!(
                payload_json, fixture.expected_payload_json,
                "{}",
                fixture.name
            );
            assert_eq!(
                snapshot_item_digest(&fixture.subject_id, &payload_json, &blob).unwrap(),
                fixture.expected_digest,
                "{}",
                fixture.name
            );
        }
    }

    #[test]
    fn skips_known_undeclared_stream_but_keeps_global_order() {
        let mut other = event(8, "delete", "{}".into(), None);
        other.stream = "device.track".into();
        other.subject_type = "track".into();
        other.supported_by_consumer = false;
        other.payload_digest = event_digest(&other, &[]).unwrap();
        let batch = validate_change_page(page(7, vec![other]), "sonar-test", 7).unwrap();
        assert!(matches!(
            batch.events[0].operation,
            ValidatedOperation::Skip
        ));
    }

    #[test]
    fn artifact_transport_deadlines_fit_inside_the_service_boot_budget() {
        assert_eq!(CONNECT_TIMEOUT, Duration::from_secs(10));
        assert_eq!(REQUEST_TIMEOUT, Duration::from_secs(30));
        assert!(CONNECT_TIMEOUT < REQUEST_TIMEOUT);
        assert!(REQUEST_TIMEOUT < Duration::from_secs(180));
    }

    #[test]
    fn only_rate_limits_and_server_failures_are_transient_http_unavailability() {
        for status in [
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
            reqwest::StatusCode::from_u16(524).unwrap(),
        ] {
            let error = anyhow::Error::new(ArtifactHttpStatusError {
                body: "unavailable".into(),
                code: None,
                status,
            });
            assert!(ArtifactClient::is_transport_failure(&error), "{status}");
        }
        for status in [
            reqwest::StatusCode::BAD_REQUEST,
            reqwest::StatusCode::UNAUTHORIZED,
            reqwest::StatusCode::NOT_FOUND,
        ] {
            let error = anyhow::Error::new(ArtifactHttpStatusError {
                body: "semantic rejection".into(),
                code: None,
                status,
            });
            assert!(!ArtifactClient::is_transport_failure(&error), "{status}");
        }
    }

    #[test]
    fn only_the_typed_stale_snapshot_conflict_is_retryable() {
        let stale = anyhow::Error::new(ArtifactHttpStatusError {
            body: "stale".into(),
            code: Some("stale_artifact_snapshot_page".into()),
            status: reqwest::StatusCode::CONFLICT,
        });
        assert!(ArtifactClient::is_stale_snapshot_page(&stale));

        for (status, code) in [
            (
                reqwest::StatusCode::CONFLICT,
                Some("stale_artifact_rebuild".into()),
            ),
            (
                reqwest::StatusCode::UNAUTHORIZED,
                Some("stale_artifact_snapshot_page".into()),
            ),
            (reqwest::StatusCode::CONFLICT, None),
        ] {
            let error = anyhow::Error::new(ArtifactHttpStatusError {
                body: "definitive rejection".into(),
                code,
                status,
            });
            assert!(!ArtifactClient::is_stale_snapshot_page(&error));
        }
    }

    #[tokio::test]
    async fn artifact_request_times_out_when_an_accepted_peer_never_responds() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let stalled_peer = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let client = ArtifactClient::with_timeouts(
            format!("http://{address}"),
            "test",
            "sonar-test".into(),
            Duration::from_millis(50),
            Duration::from_millis(100),
        )
        .unwrap();

        let started = Instant::now();
        let error = client.status().await.unwrap_err();
        assert!(error.chain().any(|cause| cause
            .downcast_ref::<reqwest::Error>()
            .is_some_and(reqwest::Error::is_timeout)));
        assert!(started.elapsed() < Duration::from_secs(1));
        stalled_peer.abort();
    }

    #[tokio::test]
    async fn every_consumer_status_response_rejects_the_wrong_identity() {
        let app = Router::new()
            .route(
                "/api/v1/admin/artifacts/consumers/sonar-test",
                get(|| async { Json(wrong_consumer_response()) }),
            )
            .route(
                "/api/v1/admin/artifacts/consumers",
                post(|| async { Json(wrong_consumer_response()) }),
            )
            .route(
                "/api/v1/admin/artifacts/consumers/sonar-test/activate",
                post(|| async { Json(wrong_consumer_response()) }),
            )
            .route(
                "/api/v1/admin/artifacts/consumers/sonar-test/checkpoint",
                post(|| async { Json(wrong_consumer_response()) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let client =
            ArtifactClient::new(format!("http://{address}"), "test", "sonar-test".into()).unwrap();

        let errors = [
            client.status().await.unwrap_err(),
            client.register().await.unwrap_err(),
            client.activate().await.unwrap_err(),
            client
                .acknowledge_exact(&"a".repeat(64), 1, 2, 3)
                .await
                .unwrap_err(),
        ];
        assert!(errors
            .iter()
            .all(|error| format!("{error:#}").contains("wrong consumer")));
        server.abort();
    }

    #[tokio::test]
    async fn malformed_success_response_is_not_classified_as_transport_unavailability() {
        let app = Router::new().route(
            "/api/v1/admin/artifacts/consumers/sonar-test",
            get(|| async { "{" }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let client =
            ArtifactClient::new(format!("http://{address}"), "test", "sonar-test".into()).unwrap();

        let error = client.status().await.unwrap_err();
        assert!(!ArtifactClient::is_transport_failure(&error));
        server.abort();
    }
}
