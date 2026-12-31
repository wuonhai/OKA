use std::path::Path;

use oka_protocol::ServerMode;
use oka_server::{
    build_router_with_static, now_ms, open_account_store, resolve_static_web_dir,
    spawn_alwayson_loop, spawn_effect_worker, AppConfig, HostPool,
};
use rand::RngCore;

fn resolve_or_init_master_secret(cfg: &AppConfig) -> Vec<u8> {
    if let Some(secret) = cfg.embed_secret.as_deref().filter(|s| !s.is_empty()) {
        return secret.as_bytes().to_vec();
    }
    let key_path = cfg.data_dir.join(".oka_master_key");
    if let Ok(bytes) = std::fs::read(&key_path) {
        if bytes.len() >= 32 {
            return bytes;
        }
    }
    let _ = std::fs::create_dir_all(&cfg.data_dir);
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    let _ = write_secret_file(&key_path, &key);
    key.to_vec()
}

fn write_secret_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::write(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "oka_server=info,tower_http=info".into()),
        )
        .init();

    let cfg = AppConfig::load().expect("load oka-server configuration");
    std::fs::create_dir_all(&cfg.data_dir).expect("create oka-server data_dir");

    let master_secret = resolve_or_init_master_secret(&cfg);
    let accounts = open_account_store(&cfg.data_dir, cfg.account_db_url.as_deref())
        .await
        .expect("initialize account store");
    tracing::info!(backend = accounts.backend_name(), "account store ready");

    if let Some(owner) = &cfg.owner {
        accounts
            .sync_preset_owner(&owner.username, &owner.password, now_ms())
            .await
            .expect("sync preset owner account");
        tracing::info!(username = %owner.username, "preset owner account synced");
    } else if cfg.mode == ServerMode::Server {
        tracing::warn!(
            "running in ServerMode::Server without preset owner configured (set OKA_OWNER_USERNAME/OKA_OWNER_PASSWORD or [owner] in config.toml)"
        );
    }

    let static_dir = resolve_static_web_dir(cfg.static_dir.as_deref());
    if let Some(ref dir) = static_dir {
        tracing::info!(path = %dir.display(), "serving web static assets");
    }

    let (pool, eff_rx) = HostPool::from_app_config(&cfg, Some(accounts), &master_secret);
    let _worker = spawn_effect_worker(pool.clone(), eff_rx);
    let _alwayson = spawn_alwayson_loop(pool.clone());
    let app = build_router_with_static(pool, static_dir);

    let listener = tokio::net::TcpListener::bind(&cfg.bind)
        .await
        .expect("bind oka-server listener");
    tracing::info!("oka-server listening on http://{} (mode={:?})", cfg.bind, cfg.mode);
    axum::serve(listener, app).await.expect("serve oka-server");
}
