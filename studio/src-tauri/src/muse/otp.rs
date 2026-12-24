//! SSRF-safe OTP URL validator and built-in/generic HTTP OTP inbox poller.

use std::{
    collections::HashSet,
    net::{IpAddr, ToSocketAddrs},
    time::{Duration, Instant},
};

use regex::Regex;
use reqwest::{header::HeaderName, redirect::Policy, Client, Method};
use url::Url;

const BUILTIN_TEMPMAIL_HOSTS: &[&str] = &[
    "tuan89.site",
    "www.tuan89.site",
    "shoptoolgiare.com",
    "www.shoptoolgiare.com",
];
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Default)]
pub struct OtpSnapshot {
    pub kind: String,
    pub max_id: i64,
    pub messages: Vec<(i64, String)>,
    pub seen_codes: Vec<String>,
}

fn is_forbidden_ip(ip: IpAddr, allow_private: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_link_local() || v4.is_multicast() || v4.is_unspecified() {
                return true;
            }
            if v4.is_loopback() || v4.is_private() {
                let oct = v4.octets();
                if oct[0] == 100 && (oct[1] & 0xC0) == 64 {
                    return false;
                }
                return !allow_private;
            }
            false
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ip(IpAddr::V4(mapped), allow_private);
            }
            if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                return true;
            }
            let seg0 = v6.segments()[0];
            let unique_local = (seg0 & 0xfe00) == 0xfc00;
            let link_local = (seg0 & 0xffc0) == 0xfe80;
            if link_local {
                return true;
            }
            if unique_local {
                return !allow_private;
            }
            false
        }
    }
}

pub fn allow_private_providers() -> bool {
    std::env::var("STUDIO_ALLOW_PRIVATE_PROVIDERS")
        .map(|v| v.trim() == "1")
        .unwrap_or(false)
}

pub fn validate_otp_url(raw: &str, allow_private: bool) -> Result<Url, String> {
    let cleaned = raw.trim();
    if cleaned.is_empty() {
        return Err("URL nhận OTP không được để trống".to_string());
    }
    let parsed = Url::parse(cleaned).map_err(|e| format!("URL nhận OTP không hợp lệ: {e}"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("URL nhận OTP phải bắt đầu bằng http:// hoặc https://".to_string());
    }
    let host = parsed
        .host_str()
        .map(|h| h.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase())
        .unwrap_or_default();
    if host.is_empty() {
        return Err("URL nhận OTP thiếu host".to_string());
    }
    if host == "localhost" {
        if !allow_private {
            return Err("URL nhận OTP không được trỏ tới địa chỉ nội bộ".to_string());
        }
        return Ok(parsed);
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_forbidden_ip(ip, allow_private) {
            return Err("URL nhận OTP không được trỏ tới địa chỉ nội bộ".to_string());
        }
        return Ok(parsed);
    }
    let port = parsed
        .port_or_known_default()
        .unwrap_or(if scheme == "https" { 443 } else { 80 });
    if let Ok(addrs) = (host.as_str(), port).to_socket_addrs() {
        for addr in addrs {
            if is_forbidden_ip(addr.ip(), allow_private) {
                return Err("URL nhận OTP không được trỏ tới địa chỉ nội bộ".to_string());
            }
        }
    }
    Ok(parsed)
}

pub fn extract_otp_host(otp_url: &str) -> String {
    Url::parse(otp_url.trim())
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn build_tuan89_api_url(email: &str, otp_url: &str) -> Option<Url> {
    let parsed = Url::parse(otp_url.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if BUILTIN_TEMPMAIL_HOSTS.contains(&host.as_str())
        || parsed.path().contains("/api/temp-mail/inbox")
    {
        let mut api = parsed.clone();
        api.set_path("/api/temp-mail/inbox");
        api.set_query(None);
        api.query_pairs_mut().append_pair("email", email);
        api.set_fragment(None);
        return Some(api);
    }
    None
}

pub fn extract_codes_from_payload(raw_text: &str) -> Vec<String> {
    let pat = Regex::new(r"\b(\d{4,8})\b").expect("valid default otp regex");
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for caps in pat.captures_iter(raw_text) {
        let token = caps
            .get(1)
            .or_else(|| caps.get(0))
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();
        if !token.is_empty() && seen.insert(token.clone()) {
            out.push(token);
        }
    }
    out
}

fn parse_tuan89_snapshot(raw_text: &str) -> OtpSnapshot {
    let default_pat = Regex::new(r"\b(\d{4,8})\b").expect("valid default otp regex");
    let parsed: serde_json::Value = serde_json::from_str(raw_text).unwrap_or_default();
    let mut msgs_out: Vec<(i64, String)> = Vec::new();
    let mut max_id: i64 = 0;

    if let Some(items) = parsed.get("messages").and_then(|m| m.as_array()) {
        for item in items {
            let mid = item.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            if mid > max_id {
                max_id = mid;
            }
            let mut code = item
                .get("otp_code")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if code.is_empty() {
                let subj = item.get("subject").and_then(|v| v.as_str()).unwrap_or("");
                let snip = item.get("snippet").and_then(|v| v.as_str()).unwrap_or("");
                let combined = format!("{subj} {snip}");
                if let Some(c) = default_pat.captures(&combined).and_then(|cap| cap.get(1)) {
                    code = c.as_str().to_string();
                }
            }
            if !code.is_empty() {
                msgs_out.push((mid, code));
            }
        }
    }
    msgs_out.sort_by(|a, b| b.0.cmp(&a.0));
    let seen_codes = msgs_out.iter().map(|(_, c)| c.clone()).collect();
    OtpSnapshot {
        kind: "tuan89".to_string(),
        max_id,
        messages: msgs_out,
        seen_codes,
    }
}

pub async fn fetch_otp_snapshot(email: &str, otp_url: &str) -> Result<OtpSnapshot, String> {
    let allow_priv = allow_private_providers();
    let clean_email = email.trim().to_ascii_lowercase();
    let clean_url = otp_url.trim();

    let (target_url, use_tuan89) = if let Some(tuan_url) = build_tuan89_api_url(&clean_email, clean_url) {
        (validate_otp_url(tuan_url.as_str(), allow_priv)?, true)
    } else {
        (validate_otp_url(clean_url, allow_priv)?, false)
    };

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(Policy::none())
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let mut cur_url = target_url;
    let mut cur_headers: Vec<(String, String)> = vec![
        ("User-Agent".to_string(), USER_AGENT.to_string()),
        (
            "Accept".to_string(),
            "application/json, text/plain, */*".to_string(),
        ),
    ];

    let mut final_resp = None;
    for _ in 0..4 {
        let mut req = client.request(Method::GET, cur_url.clone());
        for (k, v) in &cur_headers {
            if let Ok(hname) = HeaderName::from_bytes(k.as_bytes()) {
                req = req.header(hname, v.as_str());
            }
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Lỗi gọi hộp thư OTP: {e}"))?;
        let status = resp.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let loc = resp
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .trim()
                .to_string();
            if loc.is_empty() {
                return Err("OTP URL chuyển hướng thiếu Location".to_string());
            }
            let joined = cur_url
                .join(&loc)
                .map_err(|e| format!("OTP URL redirect không hợp lệ: {e}"))?;
            let next_url = validate_otp_url(joined.as_str(), allow_priv)?;
            if next_url.host_str() != cur_url.host_str() || next_url.port() != cur_url.port() {
                cur_headers.retain(|(k, _)| {
                    !matches!(
                        k.to_ascii_lowercase().as_str(),
                        "authorization" | "x-api-key" | "api-key" | "cookie"
                    )
                });
            }
            cur_url = next_url;
            continue;
        }
        final_resp = Some(resp);
        break;
    }

    let resp = final_resp.ok_or_else(|| "OTP URL chuyển hướng quá nhiều lần".to_string())?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(format!("Hộp thư OTP trả về HTTP {status}"));
    }
    let raw_text = resp
        .text()
        .await
        .map_err(|e| format!("Lỗi đọc phản hồi OTP: {e}"))?;

    if use_tuan89 {
        return Ok(parse_tuan89_snapshot(&raw_text));
    }
    Ok(OtpSnapshot {
        kind: "generic".to_string(),
        max_id: 0,
        messages: Vec::new(),
        seen_codes: extract_codes_from_payload(&raw_text),
    })
}

pub async fn poll_fresh_otp(
    email: &str,
    otp_url: &str,
    baseline: &OtpSnapshot,
    timeout_sec: f64,
) -> Result<String, String> {
    let seen_before: HashSet<String> = baseline.seen_codes.iter().cloned().collect();
    let deadline = Instant::now() + Duration::from_secs_f64(timeout_sec.max(5.0));

    while Instant::now() < deadline {
        if let Ok(snap) = fetch_otp_snapshot(email, otp_url).await {
            if snap.kind == "tuan89" {
                for (mid, code) in &snap.messages {
                    if *mid > baseline.max_id && !code.is_empty() {
                        return Ok(code.clone());
                    }
                }
            } else {
                for code in &snap.seen_codes {
                    if !code.is_empty() && !seen_before.contains(code) {
                        return Ok(code.clone());
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(2500)).await;
    }
    Err("Hết thời gian chờ mã OTP từ hộp thư".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_blocks_ssrf_targets() {
        assert!(validate_otp_url("https://tuan89.site/?email=a%40tuan89.site", false).is_ok());
        assert!(validate_otp_url("http://100.64.0.10:8080/otp", false).is_ok());
        assert!(validate_otp_url("http://127.0.0.1:8080/otp", false).is_err());
        assert!(validate_otp_url("http://localhost:23262/api", false).is_err());
        assert!(validate_otp_url("http://169.254.169.254/latest/meta-data", false).is_err());
        assert!(validate_otp_url("ftp://example.com/otp", false).is_err());
    }

    #[test]
    fn extracts_tuan89_and_generic_otp_codes() {
        let tuan_json = r#"{"messages":[{"id":12,"subject":"Your code","otp_code":"791130"},{"id":9,"otp_code":"111222"}]}"#;
        let snap = parse_tuan89_snapshot(tuan_json);
        assert_eq!(snap.kind, "tuan89");
        assert_eq!(snap.max_id, 12);
        assert_eq!(snap.messages[0], (12, "791130".to_string()));

        let codes = extract_codes_from_payload("Your Meta confirmation code is 884422.");
        assert_eq!(codes, vec!["884422".to_string()]);
    }
}
