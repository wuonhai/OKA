use std::{
    fmt,
    path::{Path, PathBuf},
};

use oka_protocol::{
    ModelOption, ModelProviderConfig, ModelRef, ModelRoutingConfig, ServerMode,
    ThinkingLevelConfig, WebSearchMode,
};
use rustc_hash::FxHashMap;
use serde::Deserialize;

use crate::host_pool::CspConfig;

pub const DEFAULT_BIND: &str = "127.0.0.1:7788";
pub const DEFAULT_DATA_DIR: &str = ".oka-data";

#[derive(Clone, PartialEq, Eq)]
pub struct OwnerConfig {
    pub username: String,
    pub password: String,
}

impl fmt::Debug for OwnerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OwnerConfig")
            .field("username", &self.username)
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct ProviderSeedConfig {
    pub id: String,
    pub name: String,
    pub api: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub enabled: bool,
    pub models: Vec<ModelOption>,
}

impl fmt::Debug for ProviderSeedConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderSeedConfig")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("api", &self.api)
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("enabled", &self.enabled)
            .field("models", &self.models)
            .finish()
    }
}

#[derive(Clone)]
pub struct AppConfig {
    pub bind: String,
    pub mode: ServerMode,
    pub data_dir: PathBuf,
    pub embed_secret: Option<String>,
    pub frame_ancestors: Vec<String>,
    pub account_db_url: Option<String>,
    pub owner: Option<OwnerConfig>,
    pub providers: Vec<ProviderSeedConfig>,
    pub routing: Option<ModelRoutingConfig>,
    pub static_dir: Option<PathBuf>,
}

impl fmt::Debug for AppConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppConfig")
            .field("bind", &self.bind)
            .field("mode", &self.mode)
            .field("data_dir", &self.data_dir)
            .field("embed_secret", &self.embed_secret.as_ref().map(|_| "[REDACTED]"))
            .field("frame_ancestors", &self.frame_ancestors)
            .field("account_db_url", &self.account_db_url.as_ref().map(|u| redact_db_url(u)))
            .field("owner", &self.owner)
            .field("providers", &self.providers)
            .field("routing", &self.routing)
            .field("static_dir", &self.static_dir)
            .finish()
    }
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            bind: DEFAULT_BIND.to_string(),
            mode: ServerMode::Local,
            data_dir: PathBuf::from(DEFAULT_DATA_DIR),
            embed_secret: None,
            frame_ancestors: vec!["'self'".to_string()],
            account_db_url: None,
            owner: None,
            providers: Vec::new(),
            routing: None,
            static_dir: None,
        }
    }
}

fn redact_db_url(url: &str) -> String {
    let mut out = if let Some((scheme_user, rest)) = url.split_once("://") {
        if let Some((userinfo, host)) = rest.split_once('@') {
            if let Some((user, _pass)) = userinfo.split_once(':') {
                format!("{scheme_user}://{user}:[REDACTED]@{host}")
            } else {
                url.to_string()
            }
        } else {
            url.to_string()
        }
    } else {
        url.to_string()
    };
    if let Some(idx) = out.to_ascii_lowercase().find("password=") {
        let prefix = &out[..idx + "password=".len()];
        let rest = &out[idx + "password=".len()..];
        let end = rest
            .find(|c: char| c == '&' || c.is_whitespace())
            .unwrap_or(rest.len());
        out = format!("{prefix}[REDACTED]{}", &rest[end..]);
    }
    out
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("failed to read config file {path}: {source}")]
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("failed to parse config TOML: {0}")]
    Toml(#[from] toml::de::Error),
    #[error("invalid configuration: {0}")]
    Validation(String),
}

impl AppConfig {
    /// Loads configuration from `OKA_CONFIG` (or `./config.toml` if present) and applies
    /// environment variable overrides (`OKA_BIND`, `OKA_MODE`, `OKA_DATA_DIR`, etc.).
    pub fn load() -> Result<Self, ConfigError> {
        let env_lookup = |k: &str| std::env::var(k).ok();
        let explicit_path = env_lookup("OKA_CONFIG").filter(|s| !s.trim().is_empty());
        let toml_text = if let Some(path_str) = explicit_path {
            let path = PathBuf::from(path_str);
            let raw = std::fs::read_to_string(&path).map_err(|source| ConfigError::Io {
                path: path.clone(),
                source,
            })?;
            Some(raw)
        } else {
            let default_path = Path::new("config.toml");
            if default_path.is_file() {
                Some(
                    std::fs::read_to_string(default_path).map_err(|source| ConfigError::Io {
                        path: default_path.to_path_buf(),
                        source,
                    })?,
                )
            } else {
                None
            }
        };
        Self::load_with(toml_text.as_deref(), env_lookup)
    }

    pub fn from_toml_str(toml_text: &str) -> Result<Self, ConfigError> {
        Self::load_with(Some(toml_text), |_| None)
    }

    pub fn load_with<F>(toml_text: Option<&str>, env_fn: F) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut cfg = Self::default();
        if let Some(raw) = toml_text {
            if !raw.trim().is_empty() {
                cfg.apply_toml_str(raw)?;
            }
        }
        cfg.apply_env(&env_fn)?;
        Ok(cfg)
    }

    fn apply_toml_str(&mut self, raw: &str) -> Result<(), ConfigError> {
        let root: toml::Value = toml::from_str(raw)?;
        let Some(table) = root.as_table() else {
            return Err(ConfigError::Validation("root TOML value must be a table".into()));
        };

        if let Some(bind) = table.get("bind").and_then(toml::Value::as_str) {
            if !bind.trim().is_empty() {
                self.bind = bind.trim().to_string();
            }
        }
        if let Some(mode) = table.get("mode").and_then(toml::Value::as_str) {
            self.mode = parse_server_mode(mode)?;
        }
        if let Some(data_dir) = table.get("data_dir").and_then(toml::Value::as_str) {
            if !data_dir.trim().is_empty() {
                self.data_dir = PathBuf::from(data_dir.trim());
            }
        }
        if let Some(secret) = table.get("embed_secret").and_then(toml::Value::as_str) {
            if !secret.is_empty() {
                self.embed_secret = Some(secret.to_string());
            }
        }
        if let Some(db_url) = table.get("account_db_url").and_then(toml::Value::as_str) {
            if !db_url.trim().is_empty() {
                self.account_db_url = Some(db_url.trim().to_string());
            }
        }
        if let Some(static_dir) = table.get("static_dir").and_then(toml::Value::as_str) {
            if !static_dir.trim().is_empty() {
                self.static_dir = Some(PathBuf::from(static_dir.trim()));
            }
        }
        if let Some(fa) = table.get("frame_ancestors") {
            let parsed = parse_frame_ancestors_value(fa)?;
            if !parsed.is_empty() {
                self.frame_ancestors = parsed;
            }
        }
        if let Some(csp) = table.get("csp").and_then(toml::Value::as_table) {
            if let Some(fa) = csp.get("frame_ancestors") {
                let parsed = parse_frame_ancestors_value(fa)?;
                if !parsed.is_empty() {
                    self.frame_ancestors = parsed;
                }
            }
        }

        if let Some(owner_val) = table.get("owner") {
            let parsed: TomlOwner = owner_val.clone().try_into()?;
            if parsed.username.trim().is_empty() || parsed.password.is_empty() {
                return Err(ConfigError::Validation(
                    "[owner] requires non-empty username and password".into(),
                ));
            }
            self.owner = Some(OwnerConfig {
                username: parsed.username.trim().to_string(),
                password: parsed.password,
            });
        } else {
            let u = table.get("owner_username").and_then(toml::Value::as_str);
            let p = table.get("owner_password").and_then(toml::Value::as_str);
            match (u, p) {
                (Some(u), Some(p)) if !u.trim().is_empty() && !p.is_empty() => {
                    self.owner = Some(OwnerConfig {
                        username: u.trim().to_string(),
                        password: p.to_string(),
                    });
                }
                (Some(_), _) | (_, Some(_)) => {
                    return Err(ConfigError::Validation(
                        "owner_username and owner_password must both be non-empty".into(),
                    ));
                }
                (None, None) => {}
            }
        }

        if let Some(providers_val) = table.get("providers") {
            match providers_val {
                toml::Value::Array(arr) => {
                    for item in arr {
                        let p: TomlProvider = item.clone().try_into()?;
                        self.upsert_seed_provider(p.into_seed()?);
                    }
                }
                toml::Value::Table(tbl) => {
                    for (id, item) in tbl {
                        let mut p: TomlLegacyProvider = item.clone().try_into()?;
                        if p.name.is_none() {
                            p.name = Some(title_case(id));
                        }
                        self.upsert_seed_provider(p.into_seed(id));
                    }
                }
                _ => {
                    return Err(ConfigError::Validation(
                        "providers must be an array of tables or a table of provider sections"
                            .into(),
                    ));
                }
            }
        }

        // Backwards-compatible legacy section parsing: `[benchmark]`, `[compat]`, or any
        // custom top-level section table containing `base_url` + (`key` / `api_key` / `model_name`).
        const KNOWN_TOP_KEYS: &[&str] = &[
            "bind",
            "mode",
            "data_dir",
            "embed_secret",
            "frame_ancestors",
            "account_db_url",
            "static_dir",
            "csp",
            "owner",
            "owner_username",
            "owner_password",
            "providers",
            "routing",
        ];
        for (section, val) in table {
            if KNOWN_TOP_KEYS.contains(&section.as_str()) {
                continue;
            }
            let Some(sec_tbl) = val.as_table() else {
                continue;
            };
            if sec_tbl.contains_key("base_url")
                && (sec_tbl.contains_key("key")
                    || sec_tbl.contains_key("api_key")
                    || sec_tbl.contains_key("model_name")
                    || sec_tbl.contains_key("models"))
            {
                let legacy: TomlLegacyProvider = val.clone().try_into()?;
                let seed = legacy.into_seed(section);
                if self.providers.iter().all(|p| p.id != seed.id) {
                    self.providers.push(seed);
                }
            }
        }

        if let Some(routing_val) = table.get("routing") {
            let parsed: TomlRouting = routing_val.clone().try_into()?;
            self.routing = Some(parsed.into_protocol());
        }

        Ok(())
    }

    fn upsert_seed_provider(&mut self, seed: ProviderSeedConfig) {
        if let Some(existing) = self.providers.iter_mut().find(|p| p.id == seed.id) {
            *existing = seed;
        } else {
            self.providers.push(seed);
        }
    }

    fn apply_env<F>(&mut self, env_fn: &F) -> Result<(), ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        if let Some(bind) = env_fn("OKA_BIND").filter(|s| !s.trim().is_empty()) {
            self.bind = bind.trim().to_string();
        }
        if let Some(mode) = env_fn("OKA_MODE").filter(|s| !s.trim().is_empty()) {
            self.mode = parse_server_mode(&mode)?;
        }
        if let Some(dir) = env_fn("OKA_DATA_DIR").filter(|s| !s.trim().is_empty()) {
            self.data_dir = PathBuf::from(dir.trim());
        }
        if let Some(secret) = env_fn("OKA_EMBED_SECRET").filter(|s| !s.is_empty()) {
            self.embed_secret = Some(secret);
        }
        if let Some(ancestors) = env_fn("OKA_FRAME_ANCESTORS").filter(|s| !s.trim().is_empty()) {
            let parsed = split_frame_ancestors(&ancestors);
            if !parsed.is_empty() {
                self.frame_ancestors = parsed;
            }
        }
        if let Some(db_url) = env_fn("OKA_ACCOUNT_DB_URL").filter(|s| !s.trim().is_empty()) {
            self.account_db_url = Some(db_url.trim().to_string());
        }
        if let Some(static_dir) = env_fn("OKA_STATIC_DIR").filter(|s| !s.trim().is_empty()) {
            self.static_dir = Some(PathBuf::from(static_dir.trim()));
        }

        let env_user = env_fn("OKA_OWNER_USERNAME").filter(|s| !s.trim().is_empty());
        let env_pass = env_fn("OKA_OWNER_PASSWORD").filter(|s| !s.is_empty());
        match (env_user, env_pass) {
            (Some(u), Some(p)) => {
                self.owner = Some(OwnerConfig {
                    username: u.trim().to_string(),
                    password: p,
                });
            }
            (Some(u), None) => {
                if let Some(existing) = &mut self.owner {
                    existing.username = u.trim().to_string();
                } else {
                    return Err(ConfigError::Validation(
                        "OKA_OWNER_USERNAME set without OKA_OWNER_PASSWORD or [owner] password"
                            .into(),
                    ));
                }
            }
            (None, Some(p)) => {
                if let Some(existing) = &mut self.owner {
                    existing.password = p;
                } else {
                    return Err(ConfigError::Validation(
                        "OKA_OWNER_PASSWORD set without OKA_OWNER_USERNAME or [owner] username"
                            .into(),
                    ));
                }
            }
            (None, None) => {}
        }

        Ok(())
    }

    pub fn csp_config(&self) -> CspConfig {
        CspConfig {
            frame_ancestors: self.frame_ancestors.clone(),
        }
    }

    pub fn build_providers_and_keys(&self) -> (Vec<ModelProviderConfig>, FxHashMap<String, String>) {
        let mut out_providers = Vec::new();
        let mut out_keys = FxHashMap::default();
        for seed in &self.providers {
            let has_key = seed
                .api_key
                .as_ref()
                .is_some_and(|k| !k.trim().is_empty())
                || seed.api.eq_ignore_ascii_case("faux");
            if let Some(key) = &seed.api_key {
                if !key.trim().is_empty() {
                    out_keys.insert(seed.id.clone(), key.trim().to_string());
                }
            }
            out_providers.push(ModelProviderConfig {
                id: seed.id.clone(),
                name: seed.name.clone(),
                api: seed.api.clone(),
                base_url: seed.base_url.clone(),
                has_key,
                enabled: seed.enabled,
                models: seed.models.clone(),
            });
        }
        if !out_providers.iter().any(|p| p.id == "faux") {
            out_providers.push(ModelProviderConfig {
                id: "faux".into(),
                name: "Faux Local".into(),
                api: "faux".into(),
                base_url: "".into(),
                has_key: true,
                enabled: true,
                models: vec![ModelOption {
                    id: "faux-1".into(),
                    label: "Faux 1".into(),
                    context_window: 128_000,
                    supports_vision: false,
                }],
            });
        }
        (out_providers, out_keys)
    }

    pub fn effective_routing(&self) -> ModelRoutingConfig {
        if let Some(r) = &self.routing {
            return r.clone().normalized();
        }
        if let Some(first) = self
            .providers
            .iter()
            .find(|p| p.enabled && !p.api.eq_ignore_ascii_case("faux") && !p.models.is_empty())
        {
            return ModelRoutingConfig::new_single(ModelRef {
                provider_id: first.id.clone(),
                model_id: first.models[0].id.clone(),
            });
        }
        ModelRoutingConfig::new_single(ModelRef {
            provider_id: "faux".into(),
            model_id: "faux-1".into(),
        })
    }
}

fn parse_server_mode(raw: &str) -> Result<ServerMode, ConfigError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "server" => Ok(ServerMode::Server),
        "local" => Ok(ServerMode::Local),
        other => Err(ConfigError::Validation(format!(
            "unsupported server mode `{other}` (expected `local` or `server`)"
        ))),
    }
}

fn split_frame_ancestors(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c.is_whitespace())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

fn parse_frame_ancestors_value(val: &toml::Value) -> Result<Vec<String>, ConfigError> {
    match val {
        toml::Value::String(s) => Ok(split_frame_ancestors(s)),
        toml::Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Err(ConfigError::Validation(
                        "frame_ancestors array elements must be strings".into(),
                    ));
                };
                if !s.trim().is_empty() {
                    out.push(s.trim().to_string());
                }
            }
            Ok(out)
        }
        _ => Err(ConfigError::Validation(
            "frame_ancestors must be a string or array of strings".into(),
        )),
    }
}

#[derive(Deserialize)]
struct TomlOwner {
    username: String,
    password: String,
}

#[derive(Deserialize)]
struct TomlModelOption {
    id: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default = "default_ctx_window", alias = "contextWindow")]
    context_window: u32,
    #[serde(default, alias = "supportsVision")]
    supports_vision: bool,
}

fn default_ctx_window() -> u32 {
    128_000
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
struct TomlProvider {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default = "default_openai_api")]
    api: String,
    base_url: String,
    #[serde(default, alias = "key", alias = "apiKey")]
    api_key: Option<String>,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    model_name: Option<String>,
    #[serde(default)]
    models: Vec<TomlModelOption>,
}

fn default_openai_api() -> String {
    "openai-completions".to_string()
}

impl TomlProvider {
    fn into_seed(self) -> Result<ProviderSeedConfig, ConfigError> {
        if self.id.trim().is_empty() {
            return Err(ConfigError::Validation("provider id must not be empty".into()));
        }
        let mut models: Vec<ModelOption> = self
            .models
            .into_iter()
            .map(|m| ModelOption {
                label: m.label.unwrap_or_else(|| m.id.clone()),
                id: m.id,
                context_window: m.context_window,
                supports_vision: m.supports_vision,
            })
            .collect();
        if models.is_empty() {
            if let Some(mn) = self.model_name.filter(|s| !s.trim().is_empty()) {
                models.push(ModelOption {
                    id: mn.clone(),
                    label: mn,
                    context_window: 128_000,
                    supports_vision: false,
                });
            }
        }
        Ok(ProviderSeedConfig {
            name: self.name.unwrap_or_else(|| title_case(&self.id)),
            id: self.id,
            api: self.api,
            base_url: self.base_url,
            api_key: self.api_key.filter(|k| !k.trim().is_empty()),
            enabled: self.enabled,
            models,
        })
    }
}

#[derive(Deserialize)]
struct TomlLegacyProvider {
    base_url: String,
    #[serde(default, alias = "api_key")]
    key: Option<String>,
    #[serde(default, alias = "model")]
    model_name: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default = "default_openai_api")]
    api: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    models: Vec<TomlModelOption>,
}

impl TomlLegacyProvider {
    fn into_seed(self, section: &str) -> ProviderSeedConfig {
        let mut models: Vec<ModelOption> = self
            .models
            .into_iter()
            .map(|m| ModelOption {
                label: m.label.unwrap_or_else(|| m.id.clone()),
                id: m.id,
                context_window: m.context_window,
                supports_vision: m.supports_vision,
            })
            .collect();
        if models.is_empty() {
            if let Some(mn) = self.model_name.filter(|s| !s.trim().is_empty()) {
                models.push(ModelOption {
                    id: mn.clone(),
                    label: mn,
                    context_window: 128_000,
                    supports_vision: false,
                });
            }
        }
        ProviderSeedConfig {
            id: section.to_string(),
            name: self.name.unwrap_or_else(|| title_case(section)),
            api: self.api,
            base_url: self.base_url,
            api_key: self.key.filter(|k| !k.trim().is_empty()),
            enabled: self.enabled,
            models,
        }
    }
}

#[derive(Deserialize)]
struct TomlModelRef {
    #[serde(alias = "providerId")]
    provider_id: String,
    #[serde(alias = "modelId")]
    model_id: String,
}

impl From<TomlModelRef> for ModelRef {
    fn from(v: TomlModelRef) -> Self {
        Self {
            provider_id: v.provider_id,
            model_id: v.model_id,
        }
    }
}

#[derive(Deserialize)]
struct TomlRouting {
    primary: TomlModelRef,
    #[serde(default)]
    planner: Option<TomlModelRef>,
    #[serde(default)]
    executor: Option<TomlModelRef>,
    #[serde(default, alias = "thinkingLevel")]
    thinking_level: ThinkingLevelConfig,
    #[serde(default, alias = "webSearch")]
    web_search: WebSearchMode,
}

impl TomlRouting {
    fn into_protocol(self) -> ModelRoutingConfig {
        ModelRoutingConfig {
            primary: self.primary.into(),
            planner: self.planner.map(Into::into),
            executor: self.executor.map(Into::into),
            thinking_level: self.thinking_level,
            web_search: self.web_search,
        }
        .normalized()
    }
}

fn title_case(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_legacy_root_config_sections_and_redacts_secrets() {
        let raw = r#"
[benchmark]
base_url = "https://bench.example.com/"
key = "sk-bench-example-123"
model_name = "demo-flash"

[compat]
base_url = "https://compat.example.com/v1"
key = "sk-compat-example-456"
model_name = "demo/model-free"
"#;
        let cfg = AppConfig::from_toml_str(raw).unwrap();
        assert_eq!(cfg.bind, DEFAULT_BIND);
        assert_eq!(cfg.mode, ServerMode::Local);
        assert_eq!(cfg.providers.len(), 2);

        let bench = cfg.providers.iter().find(|p| p.id == "benchmark").unwrap();
        assert_eq!(bench.base_url, "https://bench.example.com/");
        assert_eq!(bench.models[0].id, "demo-flash");
        assert_eq!(bench.api_key.as_deref(), Some("sk-bench-example-123"));

        let compat = cfg.providers.iter().find(|p| p.id == "compat").unwrap();
        assert_eq!(compat.base_url, "https://compat.example.com/v1");
        assert_eq!(compat.models[0].id, "demo/model-free");

        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("sk-bench-example-123"));
        assert!(!dbg.contains("sk-compat-example-456"));
    }

    #[test]
    fn env_overrides_toml_and_defaults() {
        let toml = r#"
bind = "127.0.0.1:8787"
mode = "local"
data_dir = "./toml-data"
frame_ancestors = ["'self'", "https://toml.example"]
account_db_url = "postgres://oka:supersecret@db.internal:5432/oka"

[owner]
username = "root_owner"
password = "toml_password"

[[providers]]
id = "anthropic"
name = "Anthropic"
api = "anthropic-messages"
base_url = "https://api.anthropic.com"
api_key = "sk-ant-secret"
model_name = "claude-sonnet-4"
"#;
        let env_map = FxHashMap::from_iter([
            ("OKA_BIND", "0.0.0.0:9900"),
            ("OKA_MODE", "server"),
            ("OKA_FRAME_ANCESTORS", "'self', https://app.example.com https://embed.example.com"),
            ("OKA_OWNER_PASSWORD", "env_override_pw"),
        ]);
        let cfg = AppConfig::load_with(Some(toml), |k| env_map.get(k).map(|v| (*v).to_string())).unwrap();
        assert_eq!(cfg.bind, "0.0.0.0:9900");
        assert_eq!(cfg.mode, ServerMode::Server);
        assert_eq!(cfg.data_dir, PathBuf::from("./toml-data"));
        assert_eq!(
            cfg.frame_ancestors,
            vec!["'self'", "https://app.example.com", "https://embed.example.com"]
        );
        let owner = cfg.owner.as_ref().unwrap();
        assert_eq!(owner.username, "root_owner");
        assert_eq!(owner.password, "env_override_pw");

        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("env_override_pw"));
        assert!(!dbg.contains("supersecret"));
        assert!(!dbg.contains("sk-ant-secret"));

        let routing = cfg.effective_routing();
        assert_eq!(routing.primary.provider_id, "anthropic");
        assert_eq!(routing.primary.model_id, "claude-sonnet-4");
    }

    #[test]
    fn invalid_mode_and_empty_frame_ancestors_handling() {
        assert!(AppConfig::from_toml_str("mode = \"invalid\"").is_err());
        let cfg = AppConfig::from_toml_str("frame_ancestors = \"'self' https://a.test\"").unwrap();
        assert_eq!(cfg.frame_ancestors, vec!["'self'", "https://a.test"]);
    }

    #[test]
    fn rejects_partial_owner_and_parses_providers_table_syntax() {
        assert!(AppConfig::from_toml_str("[owner]\nusername = \"boss\"\npassword = \"\"").is_err());
        assert!(AppConfig::load_with(None, |k| {
            (k == "OKA_OWNER_USERNAME").then(|| "boss".to_string())
        })
        .is_err());
        assert!(AppConfig::load_with(None, |k| {
            (k == "OKA_OWNER_PASSWORD").then(|| "pw".to_string())
        })
        .is_err());

        let cfg = AppConfig::from_toml_str(
            r#"
account_db_url = "postgres://oka@db.internal:5432/oka?password=querysecret&sslmode=require"

[providers.openai]
api = "openai-responses"
base_url = "https://api.openai.com/v1"
api_key = "sk-table-key"
model_name = "gpt-4.1"
"#,
        )
        .unwrap();
        assert_eq!(cfg.providers.len(), 1);
        assert_eq!(cfg.providers[0].id, "openai");
        assert_eq!(cfg.providers[0].api, "openai-responses");
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("querysecret"));
        assert!(!dbg.contains("sk-table-key"));
    }

    #[test]
    fn parses_shipped_example_configs() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        for rel in [
            "../../config.example.toml",
            "../../deploy/config.example.toml",
            "../../deploy/cloud-config.example.toml",
        ] {
            let path = root.join(rel);
            let raw = std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
            AppConfig::from_toml_str(&raw)
                .unwrap_or_else(|e| panic!("failed to parse {}: {e}", path.display()));
        }
    }
}
