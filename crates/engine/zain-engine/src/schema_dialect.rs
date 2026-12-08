//! Provider JSON Schema dialect normalization and self-healing recovery
//! backed by `zain-schema-dialect`.
//!
//! Security boundary:
//! - Pure schema transformation & error classification; zero HTTP calls and
//!   zero direct reading/writing of user-home `~/.zain/schema-quirks.json`.
//! - Learned quirk persistence is strictly scoped to an explicit engine
//!   `state_dir/schema-quirks.json` path (or in-memory when `None`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use zain_schema_dialect::dialect::{DialectSpec, LearnedQuirks, apply_with_quirks};
use zain_schema_dialect::keyword::is_droppable;
use zain_schema_dialect::registry;
use zain_schema_dialect::rejection::{classify, is_schema_error};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct QuirkEntryPayload {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    rejected_keywords: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    rejected_formats: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct QuirkFilePayload {
    #[serde(default)]
    dialects: BTreeMap<String, QuirkEntryPayload>,
}

/// Process-local & state-dir-confined schema quirk store.
/// Never touches `~/.zain/schema-quirks.json`.
#[derive(Debug, Default)]
pub struct DaemonSchemaQuirkStore {
    state_path: Option<PathBuf>,
    dialects: Mutex<BTreeMap<String, LearnedQuirks>>,
}

impl DaemonSchemaQuirkStore {
    pub fn in_memory() -> Self {
        Self {
            state_path: None,
            dialects: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn from_state_path(state_path: Option<PathBuf>) -> Self {
        let mut initial = BTreeMap::new();
        if let Some(path) = state_path.as_ref()
            && let Ok(raw) = std::fs::read_to_string(path)
            && let Ok(parsed) = serde_json::from_str::<QuirkFilePayload>(&raw)
        {
            for (dialect_id, entry) in parsed.dialects {
                initial.insert(
                    dialect_id,
                    LearnedQuirks {
                        rejected_keywords: entry.rejected_keywords,
                        rejected_formats: entry.rejected_formats,
                    },
                );
            }
        }
        Self {
            state_path,
            dialects: Mutex::new(initial),
        }
    }

    pub fn learned_for(&self, dialect_id: &str) -> LearnedQuirks {
        let guard = self.dialects.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(dialect_id).cloned().unwrap_or_default()
    }

    pub fn record_keyword(&self, dialect_id: &str, keyword: &str) -> bool {
        self.record(dialect_id, Some(keyword), None)
    }

    pub fn record_format(&self, dialect_id: &str, format: &str) -> bool {
        self.record(dialect_id, None, Some(format))
    }

    fn record(&self, dialect_id: &str, keyword: Option<&str>, format: Option<&str>) -> bool {
        let mut guard = self.dialects.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(dialect_id.to_string()).or_default();
        let mut changed = false;
        if let Some(kw) = keyword
            && !entry.rejected_keywords.iter().any(|existing| existing == kw)
        {
            entry.rejected_keywords.push(kw.to_string());
            changed = true;
        }
        if let Some(fmt) = format
            && !entry.rejected_formats.iter().any(|existing| existing == fmt)
        {
            entry.rejected_formats.push(fmt.to_string());
            changed = true;
        }
        if changed {
            self.persist_locked(&guard);
        }
        changed
    }

    pub fn forget(&self, dialect_id: &str) -> bool {
        let mut guard = self.dialects.lock().unwrap_or_else(|e| e.into_inner());
        let removed = guard.remove(dialect_id).is_some();
        if removed {
            self.persist_locked(&guard);
        }
        removed
    }

    fn persist_locked(&self, map: &BTreeMap<String, LearnedQuirks>) {
        let Some(path) = self.state_path.as_ref() else {
            return;
        };
        let payload = QuirkFilePayload {
            dialects: map
                .iter()
                .map(|(id, learned)| {
                    (
                        id.clone(),
                        QuirkEntryPayload {
                            rejected_keywords: learned.rejected_keywords.clone(),
                            rejected_formats: learned.rejected_formats.clone(),
                        },
                    )
                })
                .collect(),
        };
        if let Ok(serialized) = serde_json::to_string_pretty(&payload) {
            if let Some(parent) = path.parent()
                && !parent.as_os_str().is_empty()
            {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(path, serialized);
        }
    }
}

pub fn resolve_dialect(dialect_or_provider: &str) -> &'static DialectSpec {
    let normalized = dialect_or_provider.trim().to_ascii_lowercase();
    if let Some(spec) = registry::by_id(&normalized) {
        return spec;
    }
    match normalized.as_str() {
        "codex" | "openai-compatible" | "ollama" | "llama.cpp" | "llamacpp" | "mlx" => {
            &registry::OPENAI
        }
        "google" | "google-gemini" => &registry::GEMINI,
        "claude" => &registry::ANTHROPIC,
        "lmstudio" | "lm-studio" | "local" | "" => &registry::OPENROUTER,
        _ => &registry::OPENROUTER,
    }
}

pub fn normalize_tool_value(dialect: &str, schema: &Value, store: &DaemonSchemaQuirkStore) -> Value {
    let spec = resolve_dialect(dialect);
    let learned = store.learned_for(spec.id);
    apply_with_quirks(schema, spec, &learned)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ToolSchemaInput {
    pub name: String,
    #[serde(default)]
    pub parameters: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct NormalizeToolsRequest {
    pub dialect: String,
    #[serde(default)]
    pub tools: Vec<ToolSchemaInput>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct NormalizedToolSchema {
    pub name: String,
    pub parameters: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct NormalizeToolsResponse {
    pub dialect_id: String,
    pub learned_keywords: Vec<String>,
    pub learned_formats: Vec<String>,
    pub tools: Vec<NormalizedToolSchema>,
}

pub fn normalize_tool_schemas(
    req: &NormalizeToolsRequest,
    store: &DaemonSchemaQuirkStore,
) -> NormalizeToolsResponse {
    let spec = resolve_dialect(&req.dialect);
    let learned = store.learned_for(spec.id);
    let tools = req
        .tools
        .iter()
        .map(|tool| {
            let source = if tool.parameters.is_null() {
                serde_json::json!({ "type": "object", "properties": {} })
            } else {
                tool.parameters.clone()
            };
            NormalizedToolSchema {
                name: tool.name.clone(),
                parameters: apply_with_quirks(&source, spec, &learned),
            }
        })
        .collect();
    NormalizeToolsResponse {
        dialect_id: spec.id.to_string(),
        learned_keywords: learned.rejected_keywords,
        learned_formats: learned.rejected_formats,
        tools,
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SchemaRecoverRequest {
    pub dialect: String,
    pub error_message: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct SchemaRecoveryResponse {
    pub dialect_id: String,
    pub action: String,
    pub should_retry: bool,
    pub learned_keywords: Vec<String>,
    pub learned_formats: Vec<String>,
    pub description: Option<String>,
    pub hint: Option<String>,
}

pub fn recover_schema_rejection(
    req: &SchemaRecoverRequest,
    store: &DaemonSchemaQuirkStore,
) -> SchemaRecoveryResponse {
    let spec = resolve_dialect(&req.dialect);
    let Some(rejection) = classify(&req.error_message) else {
        if is_schema_error(&req.error_message) {
            let learned = store.learned_for(spec.id);
            return SchemaRecoveryResponse {
                dialect_id: spec.id.to_string(),
                action: "unrecoverable".to_string(),
                should_retry: false,
                learned_keywords: learned.rejected_keywords,
                learned_formats: learned.rejected_formats,
                description: None,
                hint: Some(format!(
                    "provider `{}` rejected the tool schemas without naming an actionable keyword",
                    spec.id
                )),
            };
        }
        let learned = store.learned_for(spec.id);
        return SchemaRecoveryResponse {
            dialect_id: spec.id.to_string(),
            action: "not_schema_related".to_string(),
            should_retry: false,
            learned_keywords: learned.rejected_keywords,
            learned_formats: learned.rejected_formats,
            description: None,
            hint: None,
        };
    };

    for keyword in &rejection.keywords {
        let kw = keyword.as_str();
        if !is_droppable(kw) {
            let learned = store.learned_for(spec.id);
            return SchemaRecoveryResponse {
                dialect_id: spec.id.to_string(),
                action: "unrecoverable".to_string(),
                should_retry: false,
                learned_keywords: learned.rejected_keywords,
                learned_formats: learned.rejected_formats,
                description: None,
                hint: Some(format!(
                    "provider `{}` rejected load-bearing keyword `{kw}`, which cannot be stripped safely",
                    spec.id
                )),
            };
        }
    }

    let mut learned_something = false;
    let mut described = Vec::new();

    for keyword in &rejection.keywords {
        let kw = keyword.as_str();
        if store.record_keyword(spec.id, kw) {
            learned_something = true;
            described.push(format!("keyword `{kw}`"));
        }
    }

    if let Some(format) = rejection.format.as_deref()
        && store.record_format(spec.id, format)
    {
        learned_something = true;
        described.push(format!("format `{format}`"));
    }

    let learned = store.learned_for(spec.id);
    if learned_something {
        let tool = rejection
            .tool
            .as_deref()
            .map(|t| format!(" (tool `{t}`)"))
            .unwrap_or_default();
        return SchemaRecoveryResponse {
            dialect_id: spec.id.to_string(),
            action: "retry_without_construct".to_string(),
            should_retry: true,
            learned_keywords: learned.rejected_keywords,
            learned_formats: learned.rejected_formats,
            description: Some(format!(
                "provider `{}` rejected {}{tool}; stripped and persisted to daemon quirk store",
                spec.id,
                described.join(" and ")
            )),
            hint: None,
        };
    }

    let hint = if let Some(construct) = rejection
        .keyword()
        .map(ToString::to_string)
        .or(rejection.format)
    {
        format!(
            "provider `{}` rejected `{construct}` again after it was already stripped",
            spec.id
        )
    } else {
        format!(
            "provider `{}` reported a schema error naming no actionable construct",
            spec.id
        )
    };
    SchemaRecoveryResponse {
        dialect_id: spec.id.to_string(),
        action: "unrecoverable".to_string(),
        should_retry: false,
        learned_keywords: learned.rejected_keywords,
        learned_formats: learned.rejected_formats,
        description: None,
        hint: Some(hint),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_openai_and_gemini_tool_schemas() {
        let store = DaemonSchemaQuirkStore::in_memory();
        let req = NormalizeToolsRequest {
            dialect: "openai".to_string(),
            tools: vec![ToolSchemaInput {
                name: "web_fetch".to_string(),
                parameters: json!({
                    "oneOf": [
                        {
                            "type": "object",
                            "properties": {
                                "url": { "type": "string", "format": "uri" }
                            },
                            "required": ["url"]
                        },
                        {
                            "type": "object",
                            "properties": {
                                "query": { "type": "string" }
                            }
                        }
                    ]
                }),
            }],
        };

        let normalized = normalize_tool_schemas(&req, &store);
        assert_eq!(normalized.dialect_id, "openai");
        let params = &normalized.tools[0].parameters;
        assert_eq!(params.get("type").and_then(Value::as_str), Some("object"));
        assert!(params.get("oneOf").is_none());
        let url_prop = &params["properties"]["url"];
        assert!(url_prop.get("format").is_none(), "uri format must be stripped for OpenAI");

        let gemini = normalize_tool_value(
            "gemini",
            &json!({
                "type": "object",
                "$defs": { "sub": { "type": "string" } },
                "additionalProperties": false,
                "properties": {
                    "items": { "type": "array", "propertyNames": { "pattern": "^a" } }
                }
            }),
            &store,
        );
        assert!(gemini.get("$defs").is_none());
        assert!(gemini.get("additionalProperties").is_none());
        assert!(gemini["properties"]["items"].get("propertyNames").is_none());
    }

    #[test]
    fn self_healing_recovery_persists_inside_state_dir_and_bounds_retries() {
        let dir = tempfile::tempdir().expect("tempdir");
        let quirk_path = dir.path().join("schema-quirks.json");
        let store = DaemonSchemaQuirkStore::from_state_path(Some(quirk_path.clone()));

        let first = recover_schema_rejection(
            &SchemaRecoverRequest {
                dialect: "ollama".to_string(),
                error_message: "Invalid schema for function 'search': 'minItems' is not permitted."
                    .to_string(),
            },
            &store,
        );
        assert_eq!(first.dialect_id, "openai");
        assert_eq!(first.action, "retry_without_construct");
        assert!(first.should_retry);
        assert!(quirk_path.exists());

        // Reload from disk into fresh store to simulate daemon restart.
        let reloaded = DaemonSchemaQuirkStore::from_state_path(Some(quirk_path));
        let normalized = normalize_tool_schemas(
            &NormalizeToolsRequest {
                dialect: "ollama".to_string(),
                tools: vec![ToolSchemaInput {
                    name: "search".to_string(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "tags": { "type": "array", "minItems": 1 }
                        }
                    }),
                }],
            },
            &reloaded,
        );
        assert!(normalized.tools[0].parameters["properties"]["tags"].get("minItems").is_none());

        // Repeating the same error must not loop forever.
        let second = recover_schema_rejection(
            &SchemaRecoverRequest {
                dialect: "ollama".to_string(),
                error_message: "Invalid schema for function 'search': 'minItems' is not permitted."
                    .to_string(),
            },
            &reloaded,
        );
        assert_eq!(second.action, "unrecoverable");
        assert!(!second.should_retry);
    }

    #[test]
    fn ignores_non_schema_errors_and_blocks_load_bearing_strips() {
        let store = DaemonSchemaQuirkStore::in_memory();
        let rate_limit = recover_schema_rejection(
            &SchemaRecoverRequest {
                dialect: "openai".to_string(),
                error_message: "HTTP 429 Too Many Requests".to_string(),
            },
            &store,
        );
        assert_eq!(rate_limit.action, "not_schema_related");
        assert!(!rate_limit.should_retry);

        let load_bearing = recover_schema_rejection(
            &SchemaRecoverRequest {
                dialect: "openai".to_string(),
                error_message: "Invalid schema for function 'x': 'properties' is not permitted."
                    .to_string(),
            },
            &store,
        );
        assert_eq!(load_bearing.action, "unrecoverable");
        assert!(!load_bearing.should_retry);

        // Mixed droppable + load-bearing rejection must not partially persist droppable keywords.
        let mixed = recover_schema_rejection(
            &SchemaRecoverRequest {
                dialect: "gemini".to_string(),
                error_message: "Cannot find field: Unknown name \"minItems\" and Unknown name \"type\" at parameters."
                    .to_string(),
            },
            &store,
        );
        assert_eq!(mixed.action, "unrecoverable");
        assert!(!mixed.should_retry);
        assert!(store.learned_for("gemini").rejected_keywords.is_empty());
    }
}
