use anyhow::{bail, Context, Result};
use regex::Regex;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Deserialize, JsonSchema)]
pub(super) struct WebParams {
    /// HTTP(S) URL for web_fetch.
    pub url: Option<String>,
    /// Search query for web_search (Bing RSS; no API key required).
    pub query: Option<String>,
    pub max_chars: Option<usize>,
    pub max_results: Option<usize>,
}

fn decode(input: &str) -> String {
    let input = input.replace("<![CDATA[", "").replace("]]>", "");
    let numbers = Regex::new(r"&#(x[0-9a-fA-F]+|[0-9]+);").unwrap();
    numbers
        .replace_all(&input, |captures: &regex::Captures| {
            let value = &captures[1];
            let code = if let Some(hex) = value.strip_prefix('x') {
                u32::from_str_radix(hex, 16).ok()
            } else {
                value.parse().ok()
            };
            code.and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_default()
        })
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

fn plain(input: &str) -> String {
    let scripts =
        Regex::new(r"(?is)<(script|style|noscript)\b[^>]*>.*?</(?:script|style|noscript)\s*>")
            .unwrap();
    let tags = Regex::new(r"(?s)<[^>]*>").unwrap();
    let stripped = scripts.replace_all(input, " ");
    decode(&tags.replace_all(&stripped, " "))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn field(item: &str, tag: &str) -> String {
    Regex::new(&format!(r"(?is)<{tag}(?:\s[^>]*)?>(.*?)</{tag}>"))
        .unwrap()
        .captures(item)
        .map(|c| decode(&c[1]))
        .unwrap_or_default()
}

pub(super) async fn web(name: &str, params: WebParams) -> Result<Value> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .user_agent("GooseWorkspace/1.0")
        .build()?;
    let url = if name == "web_search" {
        let query = params
            .query
            .as_deref()
            .filter(|q| !q.trim().is_empty())
            .context("query is required")?;
        let mut url = reqwest::Url::parse("https://www.bing.com/search")?;
        url.query_pairs_mut()
            .append_pair("format", "rss")
            .append_pair("q", query);
        url
    } else {
        reqwest::Url::parse(params.url.as_deref().context("url is required")?)?
    };
    if !matches!(url.scheme(), "http" | "https") {
        bail!("Only HTTP(S) URLs are supported");
    }
    let mut response = client.get(url.clone()).send().await?.error_for_status()?;
    let final_url = response.url().to_string();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    if !content_type.is_empty()
        && !["text/", "json", "xml", "javascript"]
            .iter()
            .any(|kind| content_type.contains(kind))
    {
        bail!("Unsupported content type: {content_type}; use read_image for images");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            bail!("Page exceeds 2 MiB; request a smaller resource");
        }
        bytes.extend_from_slice(&chunk);
    }
    let body = String::from_utf8_lossy(&bytes);
    if name == "web_search" {
        let entries = Regex::new(r"(?is)<item>(.*?)</item>").unwrap();
        let results: Vec<_> = entries.captures_iter(&body).take(params.max_results.unwrap_or(5).clamp(1,10)).map(|entry| json!({"title":plain(&field(&entry[1],"title")),"url":field(&entry[1],"link"),"snippet":plain(&field(&entry[1],"description"))})).collect();
        if results.is_empty() {
            bail!("Search returned no RSS results; the search service may be unavailable. Try web_fetch with a known URL.");
        }
        Ok(
            json!({"query":params.query,"provider":"Bing RSS","results":results,"untrusted_content":true}),
        )
    } else {
        let html = content_type.contains("html");
        let text = if html {
            plain(&body)
        } else {
            body.into_owned()
        };
        let limit = params.max_chars.unwrap_or(20000).clamp(100, 100000);
        let truncated = text.chars().count() > limit;
        Ok(
            json!({"url":url.as_str(),"final_url":final_url,"content_type":content_type,"text":text.chars().take(limit).collect::<String>(),"truncated":truncated,"untrusted_content":true}),
        )
    }
}
