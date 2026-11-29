//! Plugin host. A plugin is a folder under `~/.bankan/plugins/<name>/` with a
//! `plugin.toml` manifest. The daemon runs each one as a separate process that
//! talks to the REST API like any other client, restarts it when it exits,
//! gives it a token that marks its writes as its own, and proxies
//! `/plugins/<name>/` to the web server the plugin runs on its assigned port.
//!
//! See docs/PLUGINS.md.

use anyhow::{bail, Context, Result};
use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{watch, Notify};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    /// Program and arguments, run from the plugin's folder.
    pub command: Vec<String>,
    /// SSE event kinds the plugin listens to (passed on as `BANKAN_EVENTS`).
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<Ui>,
    /// Custom fields the plugin may add to projects; shown in Settings.
    #[serde(default)]
    pub fields: Vec<String>,
    /// The plugin adds tools to `bankan mcp`: it serves `GET /mcp/tools` and `POST /mcp/call`.
    #[serde(default)]
    pub mcp: bool,
    /// Keep the plugin installed but don't start it.
    #[serde(default)]
    pub disabled: bool,
}

/// A tab in the web UI's sidebar that shows the plugin's own page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ui {
    pub tab: String,
    #[serde(default = "root_path")]
    pub path: String,
}

fn root_path() -> String {
    "/".into()
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct RunState {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started: Option<DateTime<Utc>>,
    pub restarts: u32,
    /// Why it last stopped, or why it couldn't start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

pub struct Plugin {
    pub manifest: Manifest,
    pub dir: PathBuf,
    token: String,
    pub port: u16,
    state: std::sync::Mutex<RunState>,
    restart: Notify,
}

impl Plugin {
    pub fn summary(&self) -> Value {
        json!({
            "name": self.manifest.name,
            "version": self.manifest.version,
            "description": self.manifest.description,
            "dir": self.dir,
            "ui": self.manifest.ui,
            "events": self.manifest.events,
            "fields": self.manifest.fields,
            "mcp": self.manifest.mcp,
            "disabled": self.manifest.disabled,
            "state": self.state.lock().unwrap().clone(),
        })
    }

    pub fn restart(&self) {
        self.restart.notify_one();
    }

    fn update(&self, f: impl FnOnce(&mut RunState)) {
        f(&mut self.state.lock().unwrap());
    }
}

#[derive(Default)]
pub struct Host {
    plugins: Vec<Arc<Plugin>>,
    /// Manifests that couldn't be loaded, shown in Settings.
    errors: Vec<String>,
}

pub fn plugins_dir(home: &Path) -> PathBuf {
    home.join("plugins")
}

/// A random token. `RandomState` is seeded from the OS's random source, so
/// two of them hashed together give 128 unpredictable bits without a new dependency.
fn new_token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    (0..2u64)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(i);
            h.write_u128(nanos);
            format!("{:016x}", h.finish())
        })
        .collect()
}

fn free_port() -> Result<u16> {
    Ok(std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 40 && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

fn load_manifest(dir: &Path) -> Result<Manifest> {
    let path = dir.join("plugin.toml");
    let m: Manifest = toml::from_str(&std::fs::read_to_string(&path)?).with_context(|| format!("parsing {}", path.display()))?;
    if !valid_name(&m.name) {
        bail!("{}: name '{}' must be lowercase letters, digits, '-' or '_'", path.display(), m.name);
    }
    if m.command.is_empty() {
        bail!("{}: command is empty", path.display());
    }
    Ok(m)
}

impl Host {
    /// Reads every `plugins/*/plugin.toml`. Folders (or symlinks to folders) without one are ignored.
    pub fn load(home: &Path) -> Host {
        let mut host = Host::default();
        let Ok(entries) = std::fs::read_dir(plugins_dir(home)) else { return host };
        let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.join("plugin.toml").is_file()).collect();
        dirs.sort();
        for dir in dirs {
            let loaded = load_manifest(&dir).and_then(|m| {
                if host.plugins.iter().any(|p| p.manifest.name == m.name) {
                    bail!("{}: another plugin is already named '{}'", dir.display(), m.name);
                }
                Ok(Plugin { manifest: m, dir: dir.canonicalize().unwrap_or(dir.clone()), token: new_token(), port: free_port()?, state: Default::default(), restart: Notify::new() })
            });
            match loaded {
                Ok(p) => host.plugins.push(Arc::new(p)),
                Err(e) => {
                    eprintln!("bankan: skipping plugin: {e:#}");
                    host.errors.push(format!("{e:#}"));
                }
            }
        }
        host
    }

    pub fn get(&self, name: &str) -> Option<&Arc<Plugin>> {
        self.plugins.iter().find(|p| p.manifest.name == name)
    }

    /// The plugin a token belongs to.
    pub fn actor(&self, token: &str) -> Option<String> {
        self.plugins.iter().find(|p| !token.is_empty() && p.token == token).map(|p| p.manifest.name.clone())
    }

    pub fn list(&self) -> Value {
        json!({ "plugins": self.plugins.iter().map(|p| p.summary()).collect::<Vec<_>>(), "errors": self.errors })
    }

    /// Starts a supervisor for each enabled plugin. They stop their plugins when `shutdown` flips to true.
    pub fn start(&self, base_url: &str, data_dir: &Path, shutdown: watch::Receiver<bool>) {
        for p in self.plugins.iter().filter(|p| !p.manifest.disabled) {
            let data = data_dir.join("plugins").join(&p.manifest.name);
            if let Err(e) = std::fs::create_dir_all(&data) {
                p.update(|s| s.last_error = Some(format!("cannot create {}: {e}", data.display())));
                continue;
            }
            let env = vec![
                ("BANKAN_URL".to_string(), base_url.to_string()),
                ("BANKAN_PLUGIN_NAME".into(), p.manifest.name.clone()),
                ("BANKAN_PLUGIN_TOKEN".into(), p.token.clone()),
                ("BANKAN_PLUGIN_PORT".into(), p.port.to_string()),
                ("BANKAN_PLUGIN_DIR".into(), p.dir.display().to_string()),
                ("BANKAN_PLUGIN_DATA".into(), data.display().to_string()),
                ("BANKAN_EVENTS".into(), p.manifest.events.join(",")),
                ("PATH".into(), search_path()),
            ];
            tokio::spawn(supervise(p.clone(), env, shutdown.clone()));
        }
    }
}

/// The daemon's PATH plus the usual places user-installed tools live, since a
/// launchd or systemd service starts with a bare PATH that misses node, claude, etc.
fn search_path() -> String {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    let home = dirs::home_dir().unwrap_or_default();
    for extra in [home.join(".local/bin"), home.join(".cargo/bin"), "/opt/homebrew/bin".into(), "/usr/local/bin".into(), "/usr/bin".into(), "/bin".into()] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    std::env::join_paths(dirs).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Copies a child's output into the daemon's log, one prefixed line at a time.
fn pipe_lines(name: String, out: impl tokio::io::AsyncRead + Unpin + Send + 'static) {
    tokio::spawn(async move {
        let mut lines = BufReader::new(out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            println!("[{name}] {line}");
        }
    });
}

/// Asks the plugin to stop (SIGTERM, so it can stop its own children), then kills it after a grace period.
async fn stop(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let _ = std::process::Command::new("kill").args(["-TERM", &pid.to_string()]).status();
        if tokio::time::timeout(Duration::from_secs(8), child.wait()).await.is_ok() {
            return;
        }
    }
    let _ = child.kill().await;
}

/// Resolves once the daemon starts shutting down.
async fn stopping(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|stop| *stop).await;
}

async fn supervise(p: Arc<Plugin>, env: Vec<(String, String)>, mut shutdown: watch::Receiver<bool>) {
    let name = p.manifest.name.clone();
    let mut backoff = 1u64;
    loop {
        if *shutdown.borrow_and_update() {
            return;
        }
        let started = Instant::now();
        let mut cmd = tokio::process::Command::new(&p.manifest.command[0]);
        cmd.args(&p.manifest.command[1..])
            .current_dir(&p.dir)
            .envs(env.iter().cloned())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut restart_now = false;
        match cmd.spawn() {
            Err(e) => {
                println!("bankan: plugin {name} failed to start: {e}");
                p.update(|s| s.last_error = Some(format!("failed to start {}: {e}", p.manifest.command[0])));
            }
            Ok(mut child) => {
                println!("bankan: started plugin {name} (pid {}, port {})", child.id().unwrap_or(0), p.port);
                p.update(|s| {
                    s.running = true;
                    s.pid = child.id();
                    s.started = Some(Utc::now());
                });
                if let Some(out) = child.stdout.take() {
                    pipe_lines(name.clone(), out);
                }
                if let Some(err) = child.stderr.take() {
                    pipe_lines(name.clone(), err);
                }
                tokio::select! {
                    status = child.wait() => {
                        let msg = match status {
                            Ok(st) => format!("exited with {st}"),
                            Err(e) => format!("wait failed: {e}"),
                        };
                        println!("bankan: plugin {name} {msg}");
                        p.update(|s| s.last_error = Some(msg));
                    }
                    _ = stopping(&mut shutdown) => {
                        stop(&mut child).await;
                        p.update(|s| { s.running = false; s.pid = None; });
                        return;
                    }
                    _ = p.restart.notified() => {
                        println!("bankan: restarting plugin {name}");
                        stop(&mut child).await;
                        restart_now = true;
                    }
                }
                p.update(|s| {
                    s.running = false;
                    s.pid = None;
                });
            }
        }
        p.update(|s| s.restarts += 1);
        if restart_now {
            backoff = 1;
            continue;
        }
        // A plugin that ran for a while gets restarted quickly; one that keeps crashing waits longer each time.
        if started.elapsed() > Duration::from_secs(60) {
            backoff = 1;
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
            _ = p.restart.notified() => { backoff = 1; continue; }
            _ = stopping(&mut shutdown) => return,
        }
        backoff = (backoff * 2).min(60);
    }
}

// --- UI proxy -----------------------------------------------------------------

const HOP_BY_HOP: &[&str] = &["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-connection", "host", "content-length"];

/// Forwards a request to the plugin's web server and streams the response back.
/// It speaks HTTP/1.0 with `Connection: close`, so the plugin sends a plain
/// body that ends when the connection closes: that keeps this to a socket and
/// a header parser, and server-sent events stream through unchanged.
pub async fn forward(port: u16, path_and_query: &str, req: Request) -> Result<Response> {
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, 16 << 20).await?;
    let mut head = format!("{} {path_and_query} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: {}\r\n", parts.method, body.len());
    for (k, v) in &parts.headers {
        if let (false, Ok(v)) = (HOP_BY_HOP.contains(&k.as_str()), v.to_str()) {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
    }
    head.push_str("\r\n");

    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.context("the plugin isn't accepting connections")?;
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&body).await?;

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).await?;
    let code: u16 = line.split_whitespace().nth(1).and_then(|c| c.parse().ok()).context("bad response from plugin")?;
    let mut res = Response::builder().status(StatusCode::from_u16(code)?);
    let mut chunked = false;
    loop {
        line.clear();
        if reader.read_line(&mut line).await? == 0 {
            bail!("plugin closed the connection mid-response");
        }
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        let Some((k, v)) = l.split_once(':') else { continue };
        let k = k.trim().to_ascii_lowercase();
        chunked |= k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked");
        if !HOP_BY_HOP.contains(&k.as_str()) || k == "content-length" {
            res = res.header(HeaderName::from_bytes(k.as_bytes())?, HeaderValue::from_str(v.trim())?);
        }
    }
    if chunked {
        bail!("plugin sent a chunked response to an HTTP/1.0 request");
    }
    let stream = futures::stream::unfold(Some(reader), |r| async move {
        let mut r = r?;
        let mut buf = vec![0u8; 16 * 1024];
        match r.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(Bytes::from(buf)), Some(r)))
            }
            Err(e) => Some((Err(e), None)),
        }
    });
    Ok(res.body(Body::from_stream(stream))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_manifests_and_skips_bad_ones() {
        let home = tempfile::tempdir().unwrap();
        let dir = plugins_dir(home.path());
        std::fs::create_dir_all(dir.join("runner")).unwrap();
        std::fs::write(
            dir.join("runner/plugin.toml"),
            "name = \"runner\"\nversion = \"0.1.0\"\ncommand = [\"node\", \"runner.mjs\", \"serve\"]\nevents = [\"ticket\"]\nui = { tab = \"Runner\" }\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("bad")).unwrap();
        std::fs::write(dir.join("bad/plugin.toml"), "name = \"Bad Name\"\ncommand = [\"x\"]\n").unwrap();
        std::fs::create_dir_all(dir.join("not-a-plugin")).unwrap();

        let host = Host::load(home.path());
        assert_eq!(host.plugins.len(), 1);
        assert_eq!(host.errors.len(), 1);
        let p = host.get("runner").unwrap();
        assert_eq!(p.manifest.ui.as_ref().unwrap().path, "/");
        assert_eq!(host.actor(&p.token).as_deref(), Some("runner"));
        assert_eq!(host.actor(""), None);
        assert_eq!(host.actor("nope"), None);
        assert_eq!(new_token().len(), 32);
        assert_ne!(new_token(), new_token());
    }
}
