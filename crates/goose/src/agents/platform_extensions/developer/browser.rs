use super::shell_process::ShellProcess;
use crate::config::paths::Paths;
use anyhow::{bail, Context, Result};
use futures::{SinkExt, StreamExt};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::{Duration, Instant},
};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

#[derive(Default, Deserialize, JsonSchema)]
pub(super) struct BrowserParams {
    /// False reads only page metadata without replacing the model's element references.
    pub include_elements: Option<bool>,
    /// Include a preview image only when the page revision differs from this value.
    pub previous_revision: Option<String>,
    #[serde(default)]
    pub include_image: bool,
    /// Prepare an empty browser in advance when enabled in application settings.
    #[serde(default)]
    pub prewarm: bool,
    #[serde(default)]
    pub release_prewarm: bool,
    pub url: Option<String>,
    /// CSS selector or numeric ref from the most recent browser_snapshot.
    pub selector: Option<String>,
    pub element_ref: Option<usize>,
    pub text: Option<String>,
    #[serde(default)]
    pub clear: bool,
    pub key: Option<String>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub delta_y: Option<f64>,
    pub wait_ms: Option<u64>,
}

struct Browser {
    _process: ShellProcess,
    _profile_lock: std::fs::File,
    control: Cdp,
    navigation: Arc<StdMutex<Navigation>>,
}
struct Cdp {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    sequence: u64,
}
#[derive(Default)]
struct Navigation {
    requested: Option<String>,
    epoch: Option<f64>,
    error: Option<String>,
}
struct BrowserSession {
    browser: Mutex<Browser>,
    preview: Mutex<Cdp>,
    opened: AtomicBool,
    navigation: Arc<StdMutex<Navigation>>,
    launch_ms: u128,
}
#[derive(Default)]
pub(super) struct Browsers(Mutex<HashMap<String, Arc<BrowserSession>>>);

fn executable() -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("GOOSE_BROWSER_PATH") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
        bail!("GOOSE_BROWSER_PATH does not point to a browser executable");
    }
    for name in [
        "msedge",
        "chrome",
        "chromium",
        "chromium-browser",
        "google-chrome",
    ] {
        if let Ok(path) = which::which(name) {
            return Ok(path);
        }
    }
    #[cfg(windows)]
    for location in ["PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"] {
        if let Some(root) = std::env::var_os(location) {
            for relative in [
                "Microsoft/Edge/Application/msedge.exe",
                "Google/Chrome/Application/chrome.exe",
            ] {
                let path = PathBuf::from(&root).join(relative);
                if path.is_file() {
                    return Ok(path);
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    for path in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ] {
        if PathBuf::from(path).is_file() {
            return Ok(PathBuf::from(path));
        }
    }
    bail!("Chromium/Edge/Chrome was not found. Install one or set GOOSE_BROWSER_PATH.")
}

impl Browser {
    async fn launch(owner: &str) -> Result<BrowserSession> {
        let started = Instant::now();
        let profile = Paths::data_dir()
            .join("browser")
            .join(blake3::hash(owner.as_bytes()).to_hex().as_str());
        std::fs::create_dir_all(&profile)?;
        let profile_lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(profile.join("workspace-profile.lock"))?;
        fs2::FileExt::try_lock_exclusive(&profile_lock).context(
            "This chat's browser profile is already in use by another application instance",
        )?;
        match std::fs::remove_file(profile.join("DevToolsActivePort")) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let mut command = tokio::process::Command::new(executable()?);
        command
            .args([
                "--headless=new",
                "--remote-debugging-port=0",
                "--remote-debugging-address=127.0.0.1",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-extensions",
                "--disable-sync",
                "--disable-crash-reporter",
                "--window-size=1200,800",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let process = ShellProcess::spawn(&mut command)?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()?;
        let mut endpoint = None;
        for _ in 0..100 {
            if let Ok(port_file) = std::fs::read_to_string(profile.join("DevToolsActivePort")) {
                if let Some(port) = port_file
                    .lines()
                    .next()
                    .and_then(|line| line.parse::<u16>().ok())
                {
                    if let Ok(response) = client
                        .get(format!("http://127.0.0.1:{port}/json/list"))
                        .send()
                        .await
                    {
                        if let Ok(pages) = response.json::<Vec<Value>>().await {
                            endpoint = pages
                                .iter()
                                .find(|page| page["type"] == "page")
                                .and_then(|page| page["webSocketDebuggerUrl"].as_str())
                                .map(str::to_owned);
                            if endpoint.is_some() {
                                break;
                            }
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let endpoint =
            endpoint.context("Browser did not start its debugging endpoint within 10 seconds")?;
        let (socket, _) = connect_async(&endpoint).await?;
        let mut control = Cdp {
            socket,
            sequence: 0,
        };
        control.cdp("Page.enable", json!({})).await?;
        control
            .cdp(
                "Emulation.setDeviceMetricsOverride",
                json!({"width":1200,"height":800,"deviceScaleFactor":1,"mobile":false}),
            )
            .await?;
        control
            .cdp("Page.setDownloadBehavior", json!({"behavior":"deny"}))
            .await?;
        let (socket, _) = connect_async(&endpoint).await?;
        let navigation = Arc::new(StdMutex::new(Navigation::default()));
        Ok(BrowserSession {
            browser: Mutex::new(Self {
                _process: process,
                _profile_lock: profile_lock,
                control,
                navigation: Arc::clone(&navigation),
            }),
            preview: Mutex::new(Cdp {
                socket,
                sequence: 0,
            }),
            opened: AtomicBool::new(false),
            navigation,
            launch_ms: started.elapsed().as_millis(),
        })
    }
}

impl Cdp {
    async fn cdp(&mut self, method: &str, params: Value) -> Result<Value> {
        self.sequence += 1;
        let id = self.sequence;
        self.socket
            .send(Message::Text(
                json!({"id":id,"method":method,"params":params})
                    .to_string()
                    .into(),
            ))
            .await?;
        tokio::time::timeout(Duration::from_secs(12), async {
            while let Some(message) = self.socket.next().await {
                let message = message?;
                if let Message::Text(text) = message {
                    let value: Value = serde_json::from_str(&text)?;
                    if value["id"]==id {
                        if let Some(error) = value.get("error") { bail!("Browser protocol error: {error}"); }
                        return Ok(value["result"].clone());
                    }
                    if value["method"]=="Page.javascriptDialogOpening" {
                        bail!("Page opened a JavaScript dialog; close/reopen the browser to dismiss it");
                    }
                }
            }
            bail!("Browser connection closed; use browser_close then browser_open")
        }).await.context("Browser operation timed out")?
    }

    async fn evaluate(&mut self, expression: String) -> Result<Value> {
        let result = self.cdp("Runtime.evaluate",json!({"expression":expression,"returnByValue":true,"awaitPromise":true,"timeout":10000})).await?;
        if let Some(error) = result.get("exceptionDetails") {
            bail!("Page operation failed: {error}");
        }
        Ok(result["result"]["value"].clone())
    }
}

impl Browser {
    async fn cdp(&mut self, method: &str, params: Value) -> Result<Value> {
        self.control.cdp(method, params).await
    }
    async fn evaluate(&mut self, expression: String) -> Result<Value> {
        self.control.evaluate(expression).await
    }

    async fn snapshot(&mut self) -> Result<Value> {
        self.evaluate(r#"(() => {
            const visible = element => {const rect=element.getBoundingClientRect();return rect.width>0&&rect.height>0&&getComputedStyle(element).visibility!=='hidden'};
            window.__gooseBrowserElements=Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[contenteditable="true"]')).filter(visible).slice(0,150);
            return {url:location.href,title:document.title,ready:document.readyState,text:(document.body?.innerText||'').slice(0,20000),elements:window.__gooseBrowserElements.map((element,ref)=>({ref,tag:element.tagName.toLowerCase(),type:element.getAttribute('type'),label:(element.getAttribute('aria-label')||element.innerText||element.getAttribute('placeholder')||element.getAttribute('name')||'').slice(0,180),href:element.href||null})),width:innerWidth,height:innerHeight,untrusted_content:true};
        })()"#.into()).await
    }

    async fn select(&mut self, params: &BrowserParams) -> Result<()> {
        let expression = if let Some(selector) = &params.selector {
            format!(
                "document.querySelector({})",
                serde_json::to_string(selector)?
            )
        } else if let Some(reference) = params.element_ref {
            format!("window.__gooseBrowserElements?.[{reference}]")
        } else {
            "document.activeElement".to_owned()
        };
        let selected = self.evaluate(format!("(() => {{const e={expression};if(!e||!e.isConnected)throw new Error('Element not found; refresh browser_snapshot');window.__gooseBrowserSelected=e;e.scrollIntoView({{block:'center'}});e.focus();return true}})()" )).await?;
        if selected != true {
            bail!("Element could not be focused");
        }
        Ok(())
    }

    async fn operation(&mut self, name: &str, params: BrowserParams) -> Result<Value> {
        if name == "browser_snapshot" && params.include_elements == Some(false) {
            return self.evaluate("({opened:true,url:location.href,title:document.title,ready:document.readyState})".into()).await;
        }
        match name {
            "browser_open" => {
                let raw = params.url.as_deref().context("url is required")?;
                let url = reqwest::Url::parse(raw)?;
                if !matches!(url.scheme(), "http" | "https") && raw != "about:blank" {
                    bail!("Browser accepts HTTP(S) URLs and about:blank");
                }
                let epoch = self
                    .evaluate("performance.timeOrigin".into())
                    .await?
                    .as_f64();
                {
                    let mut navigation = self.navigation.lock().unwrap();
                    navigation.requested = Some(url.to_string());
                    navigation.epoch = epoch;
                    navigation.error = None;
                }
                let result = self.cdp("Page.navigate", json!({"url":url.as_str()})).await;
                let result = match result {
                    Ok(value) => value,
                    Err(error) => {
                        self.navigation.lock().unwrap().error = Some(error.to_string());
                        return Err(error);
                    }
                };
                if let Some(error) = result.get("errorText") {
                    self.navigation.lock().unwrap().error = Some(error.to_string());
                    bail!("Navigation failed: {error}");
                }
                // The document is usable before images and other resources finish loading.
                self.evaluate("new Promise(resolve => {if(document.readyState!=='loading')resolve(true);else{const timer=setTimeout(()=>resolve(false),1500);document.addEventListener('DOMContentLoaded',()=>{clearTimeout(timer);resolve(true)},{once:true})}})".into()).await?;
            }
            "browser_click" => {
                let (x, y) = if let (Some(x), Some(y)) = (params.x, params.y) {
                    (x, y)
                } else {
                    self.select(&params).await?;
                    let rect = self.evaluate("(() => {const r=window.__gooseBrowserSelected.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()".into()).await?;
                    (
                        rect["x"].as_f64().context("Invalid element position")?,
                        rect["y"].as_f64().context("Invalid element position")?,
                    )
                };
                for kind in ["mousePressed", "mouseReleased"] {
                    self.cdp(
                        "Input.dispatchMouseEvent",
                        json!({"type":kind,"x":x,"y":y,"button":"left","clickCount":1}),
                    )
                    .await?;
                }
            }
            "browser_type" => {
                self.select(&params).await?;
                self.evaluate(format!("(() => {{const e=document.activeElement;if(!(e instanceof HTMLInputElement||e instanceof HTMLTextAreaElement||e.isContentEditable))throw new Error('Focus an editable field first');if({}){{if(e.select)e.select();else{{const r=document.createRange();r.selectNodeContents(e);const s=getSelection();s.removeAllRanges();s.addRange(r)}}}}return true}})()",params.clear)).await?;
                self.cdp(
                    "Input.insertText",
                    json!({"text":params.text.context("text is required")?}),
                )
                .await?;
            }
            "browser_press" => {
                let key = params.key.as_deref().context("key is required")?;
                let code = match key {
                    "Enter" => 13,
                    "Tab" => 9,
                    "Escape" => 27,
                    "Backspace" => 8,
                    "ArrowLeft" => 37,
                    "ArrowUp" => 38,
                    "ArrowRight" => 39,
                    "ArrowDown" => 40,
                    "Delete" => 46,
                    _ => 0,
                };
                for kind in ["keyDown", "keyUp"] {
                    self.cdp("Input.dispatchKeyEvent",json!({"type":kind,"key":key,"windowsVirtualKeyCode":code,"text":if key=="Enter"&&kind=="keyDown"{"\r"}else{""}})).await?;
                }
            }
            "browser_scroll" => {
                self.cdp("Input.dispatchMouseEvent",json!({"type":"mouseWheel","x":params.x.unwrap_or(600.0),"y":params.y.unwrap_or(400.0),"deltaX":0,"deltaY":params.delta_y.unwrap_or(600.0)})).await?;
            }
            "browser_back" | "browser_forward" => {
                let history = self.cdp("Page.getNavigationHistory", json!({})).await?;
                let current = history["currentIndex"].as_i64().unwrap_or(0);
                let next = current + if name == "browser_back" { -1 } else { 1 };
                let entries = history["entries"]
                    .as_array()
                    .context("Missing navigation history")?;
                if next >= 0 && (next as usize) < entries.len() {
                    self.cdp(
                        "Page.navigateToHistoryEntry",
                        json!({"entryId":entries[next as usize]["id"]}),
                    )
                    .await?;
                }
            }
            "browser_reload" => {
                self.cdp("Page.reload", json!({})).await?;
            }
            "browser_wait" => {
                tokio::time::sleep(Duration::from_millis(
                    params.wait_ms.unwrap_or(500).min(10000),
                ))
                .await;
            }
            "browser_screenshot" => {
                let image = self
                    .cdp(
                        "Page.captureScreenshot",
                        json!({"format":"png","captureBeyondViewport":false}),
                    )
                    .await?;
                return Ok(
                    json!({"data":image["data"],"mime":"image/png","width":1200,"height":800}),
                );
            }
            "browser_snapshot" => {}
            _ => bail!("Unknown browser operation"),
        }
        if name != "browser_snapshot" && name != "browser_open" {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let mut result = self.snapshot().await?;
        result["loading"] = json!(result["ready"] == "loading");
        Ok(result)
    }
}

impl BrowserSession {
    async fn view(&self, params: &BrowserParams) -> Result<Value> {
        if !self.opened.load(Ordering::Relaxed) {
            return Ok(json!({"opened":false,"warmed":true,"launch_ms":self.launch_ms}));
        }
        let mut preview = self.preview.lock().await;
        let mut value=preview.evaluate(r#"(() => {
            if(!window.__goosePreview){const state={revision:0};window.__goosePreview=state;new MutationObserver(()=>state.revision++).observe(document,{subtree:true,childList:true,attributes:true,characterData:true});for(const event of ['scroll','resize','input','change','load'])addEventListener(event,()=>state.revision++,true)}
            return {opened:true,url:location.href,title:document.title,ready:document.readyState,epoch:performance.timeOrigin,revision:[performance.timeOrigin,window.__goosePreview.revision,location.href,scrollX,scrollY,innerWidth,innerHeight,document.readyState].join(':')};
        })()"#.into()).await?;
        let stale;
        {
            let mut navigation = self.navigation.lock().unwrap();
            stale = navigation.requested.is_some() && navigation.epoch == value["epoch"].as_f64();
            if let Some(error) = &navigation.error {
                value["error"] = json!(error);
            }
            if stale {
                value["url"] = json!(navigation.requested);
                value["title"] = json!("Загрузка страницы…");
            } else if value["ready"] != "loading" {
                navigation.requested = None;
                navigation.epoch = None;
            }
        }
        value["loading"] = json!(stale || value["ready"] == "loading");
        value["preview_stale"] = json!(stale);
        if params.include_image
            && !stale
            && params.previous_revision.as_deref() != value["revision"].as_str()
        {
            let image = preview
                .cdp(
                    "Page.captureScreenshot",
                    json!({"format":"jpeg","quality":75,"captureBeyondViewport":false}),
                )
                .await?;
            value["image"] = json!({"data":image["data"],"mime":"image/jpeg"});
        }
        Ok(value)
    }
}

impl Browsers {
    pub(super) async fn call(
        &self,
        owner: &str,
        name: &str,
        params: BrowserParams,
    ) -> Result<Value> {
        if name == "browser_close" {
            let removed = self.0.lock().await.remove(owner);
            if let Some(browser) = removed {
                let mut control = browser.browser.lock().await;
                control._process.kill().await?;
                fs2::FileExt::unlock(&control._profile_lock)?;
            }
            return Ok(json!({"closed":true}));
        }
        let mut registry = self.0.lock().await;
        if params.release_prewarm {
            if registry
                .get(owner)
                .is_some_and(|browser| !browser.opened.load(Ordering::Relaxed))
            {
                if let Some(browser) = registry.remove(owner) {
                    let mut control = browser.browser.lock().await;
                    control._process.kill().await?;
                    fs2::FileExt::unlock(&control._profile_lock)?;
                }
            }
            return Ok(json!({"released":true}));
        }
        if !registry.contains_key(owner) {
            if name == "browser_snapshot"
                && params.include_elements == Some(false)
                && !params.prewarm
            {
                return Ok(json!({"opened":false}));
            }
            if name != "browser_open" && !params.prewarm {
                bail!("Open a page with browser_open first");
            }
            if registry.len() >= 8 {
                if let Some(id) = registry
                    .iter()
                    .find(|(_, browser)| !browser.opened.load(Ordering::Relaxed))
                    .map(|(id, _)| id.clone())
                {
                    registry.remove(&id);
                }
            }
            if registry.len() >= 8 {
                bail!("Maximum 8 active browsers; close one first");
            }
            registry.insert(owner.to_owned(), Arc::new(Browser::launch(owner).await?));
        }
        let browser = Arc::clone(registry.get(owner).unwrap());
        drop(registry);
        if name == "browser_snapshot" && params.include_elements == Some(false) {
            return browser.view(&params).await;
        }
        if name == "browser_open" {
            browser.opened.store(true, Ordering::Relaxed);
        }
        let started = Instant::now();
        let mut result = browser.browser.lock().await.operation(name, params).await?;
        if name == "browser_open" {
            result["timings"] = json!({"launch_ms":browser.launch_ms,"navigation_ms":started.elapsed().as_millis()});
        }
        Ok(result)
    }
}
