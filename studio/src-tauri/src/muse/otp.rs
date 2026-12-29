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
const TEMPMAIL_PLUS_HOSTS: &[&str] = &["tempmail.plus", "www.tempmail.plus"];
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

fn resolve_tempmail_plus_email(email: &str, parsed: &Url) -> String {
    let direct = email.trim().to_ascii_lowercase();
    if direct.contains('@') {
        return direct;
    }
    for (k, v) in parsed.query_pairs() {
        let vt = v.trim().to_ascii_lowercase();
        if k.eq_ignore_ascii_case("email") && vt.contains('@') {
            return vt;
        }
        let kt = k.trim().to_ascii_lowercase();
        if kt.contains('@') && vt.is_empty() {
            return kt;
        }
        if vt.contains('@') {
            return vt;
        }
    }
    if let Some(frag) = parsed.fragment() {
        let cleaned = frag.trim_start_matches(['!', '?', '/']).trim().to_ascii_lowercase();
        if cleaned.contains('@') && !cleaned.contains(' ') {
            return cleaned;
        }
    }
    String::new()
}

fn build_tempmail_plus_api_url(email: &str, otp_url: &str, otp_pin: &str) -> Option<(Url, String, String)> {
    let parsed = Url::parse(otp_url.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if !TEMPMAIL_PLUS_HOSTS.contains(&host.as_str()) && !parsed.path().starts_with("/api/mails") {
        return None;
    }
    let target_email = resolve_tempmail_plus_email(email, &parsed);
    if target_email.is_empty() {
        return None;
    }
    let epin = if !otp_pin.trim().is_empty() {
        otp_pin.trim().to_string()
    } else {
        parsed
            .query_pairs()
            .find(|(k, _)| k.eq_ignore_ascii_case("epin"))
            .map(|(_, v)| v.trim().to_string())
            .unwrap_or_default()
    };
    let mut api = parsed.clone();
    api.set_path("/api/mails");
    api.set_query(None);
    {
        let mut qp = api.query_pairs_mut();
        qp.append_pair("email", &target_email);
        qp.append_pair("limit", "10");
        qp.append_pair("epin", &epin);
    }
    api.set_fragment(None);
    Some((api, target_email, epin))
}

fn build_tempmail_plus_detail_url(
    list_url: &Url,
    email: &str,
    epin: &str,
    mail_id: i64,
) -> Url {
    let mut detail = list_url.clone();
    detail.set_path(&format!("/api/mails/{mail_id}"));
    detail.set_query(None);
    {
        let mut qp = detail.query_pairs_mut();
        qp.append_pair("email", email);
        qp.append_pair("epin", epin);
    }
    detail.set_fragment(None);
    detail
}

fn strip_html_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    let mut hidden_tag: Option<&'static str> = None;
    let mut tag_buf = String::new();
    let mut last_space = true;
    for ch in raw.chars() {
        match ch {
            '<' => {
                in_tag = true;
                tag_buf.clear();
                if hidden_tag.is_none() && !last_space {
                    out.push(' ');
                    last_space = true;
                }
            }
            '>' => {
                in_tag = false;
                let tag = tag_buf
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_end_matches('/')
                    .to_ascii_lowercase();
                if let Some(active) = hidden_tag {
                    if tag == format!("/{active}") {
                        hidden_tag = None;
                    }
                } else if tag == "style" {
                    hidden_tag = Some("style");
                } else if tag == "script" {
                    hidden_tag = Some("script");
                }
                tag_buf.clear();
            }
            _ if in_tag => {
                if tag_buf.len() < 32 {
                    tag_buf.push(ch);
                }
            }
            _ if hidden_tag.is_some() => {}
            _ => {
                let c = if ch.is_whitespace() || ch == '\u{00a0}' { ' ' } else { ch };
                if c == ' ' {
                    if !last_space {
                        out.push(' ');
                        last_space = true;
                    }
                } else {
                    out.push(c);
                    last_space = false;
                }
            }
        }
    }
    out.replace("&nbsp;", " ")
}

fn extract_meta_otp_code(raw_text: &str) -> Option<String> {
    let cleaned = strip_html_tags(raw_text);
    if cleaned.is_empty() {
        return None;
    }
    let phrase_pat = Regex::new(
        r"(?i)(?:use\s+code|login\s+code|verification\s+code|confirmation\s+code|security\s+code|otp(?:\s+code)?|code\s*(?:is|:))\s*[:\-]?\s*(\d{4,8})\b",
    )
    .expect("valid otp phrase regex");
    if let Some(code) = phrase_pat
        .captures(&cleaned)
        .and_then(|cap| cap.get(1))
        .map(|m| m.as_str().to_string())
    {
        return Some(code);
    }
    let six_pat = Regex::new(r"\b(\d{6})\b").expect("valid 6-digit regex");
    if let Some(code) = six_pat
        .captures(&cleaned)
        .and_then(|cap| cap.get(1))
        .map(|m| m.as_str().to_string())
    {
        return Some(code);
    }
    let any_pat = Regex::new(r"\b(\d{4,8})\b").expect("valid fallback otp regex");
    for caps in any_pat.captures_iter(&cleaned) {
        let Some(tok) = caps.get(1).map(|m| m.as_str()) else {
            continue;
        };
        if tok == "94025" {
            continue;
        }
        if tok.len() == 4 {
            if let Ok(num) = tok.parse::<u32>() {
                if (2020..=2099).contains(&num) {
                    continue;
                }
            }
        }
        return Some(tok.to_string());
    }
    None
}

fn parse_tempmail_plus_list(raw_text: &str) -> (i64, Vec<(i64, String, bool)>) {
    let parsed: serde_json::Value = serde_json::from_str(raw_text).unwrap_or_default();
    let mut max_id = parsed
        .get("first_id")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let mut items_out: Vec<(i64, String, bool)> = Vec::new();
    if let Some(items) = parsed.get("mail_list").and_then(|m| m.as_array()) {
        for item in items {
            let mid = item.get("mail_id").and_then(|v| v.as_i64()).unwrap_or(0);
            if mid > max_id {
                max_id = mid;
            }
            let from_mail = item
                .get("from_mail")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let from_name = item
                .get("from_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let subj = item.get("subject").and_then(|v| v.as_str()).unwrap_or("");
            let subj_low = subj.to_ascii_lowercase();
            let is_meta = from_mail.contains("meta")
                || from_mail.contains("facebook")
                || from_mail.contains("muse")
                || from_name.contains("meta")
                || from_name.contains("muse")
                || subj_low.contains("meta")
                || subj_low.contains("muse");
            let code = extract_meta_otp_code(subj).unwrap_or_default();
            if mid > 0 {
                items_out.push((mid, code, is_meta));
            }
        }
    }
    items_out.sort_by(|a, b| b.0.cmp(&a.0));
    (max_id, items_out)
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

async fn http_get_ssrf_safe(
    client: &Client,
    start_url: Url,
    allow_priv: bool,
) -> Result<String, String> {
    let mut cur_url = validate_otp_url(start_url.as_str(), allow_priv)?;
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
    resp.text()
        .await
        .map_err(|e| format!("Lỗi đọc phản hồi OTP: {e}"))
}

async fn fetch_otp_snapshot_since(
    email: &str,
    otp_url: &str,
    otp_pin: &str,
    since_max_id: Option<i64>,
) -> Result<OtpSnapshot, String> {
    let allow_priv = allow_private_providers();
    let clean_email = email.trim().to_ascii_lowercase();
    let clean_url = otp_url.trim();

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(Policy::none())
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    if let Some((plus_url, resolved_email, epin)) =
        build_tempmail_plus_api_url(&clean_email, clean_url, otp_pin)
    {
        let raw_list = http_get_ssrf_safe(&client, plus_url.clone(), allow_priv).await?;
        let (max_id, mut items) = parse_tempmail_plus_list(&raw_list);
        if let Some(prev_max) = since_max_id {
            let mut detail_candidates: Vec<(usize, i64, bool)> = items
                .iter()
                .enumerate()
                .filter(|(_, (mid, code, _))| *mid > prev_max && code.is_empty())
                .map(|(idx, (mid, _, is_meta))| (idx, *mid, *is_meta))
                .collect();
            detail_candidates.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| b.1.cmp(&a.1)));
            for (idx, mid, _) in detail_candidates.into_iter().take(3) {
                let d_url = build_tempmail_plus_detail_url(&plus_url, &resolved_email, &epin, mid);
                if let Ok(raw_detail) = http_get_ssrf_safe(&client, d_url, allow_priv).await {
                    let dj: serde_json::Value =
                        serde_json::from_str(&raw_detail).unwrap_or_default();
                    let subj = dj.get("subject").and_then(|v| v.as_str()).unwrap_or("");
                    let txt = dj.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let html = dj.get("html").and_then(|v| v.as_str()).unwrap_or("");
                    let combined = format!("{subj} {txt} {html}");
                    if let Some(code) = extract_meta_otp_code(&combined) {
                        items[idx].1 = code;
                    }
                }
            }
        }
        items.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| b.0.cmp(&a.0)));
        let messages: Vec<(i64, String)> = items
            .into_iter()
            .filter(|(_, code, _)| !code.is_empty())
            .map(|(mid, code, _)| (mid, code))
            .collect();
        let seen_codes = messages.iter().map(|(_, c)| c.clone()).collect();
        return Ok(OtpSnapshot {
            kind: "tempmail_plus".to_string(),
            max_id,
            messages,
            seen_codes,
        });
    }

    let (target_url, use_tuan89) = if let Some(tuan_url) = build_tuan89_api_url(&clean_email, clean_url) {
        (tuan_url, true)
    } else {
        (Url::parse(clean_url).map_err(|e| format!("URL nhận OTP không hợp lệ: {e}"))?, false)
    };
    let raw_text = http_get_ssrf_safe(&client, target_url, allow_priv).await?;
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

pub async fn fetch_otp_snapshot(
    email: &str,
    otp_url: &str,
    otp_pin: &str,
) -> Result<OtpSnapshot, String> {
    fetch_otp_snapshot_since(email, otp_url, otp_pin, None).await
}

pub async fn poll_fresh_otp(
    email: &str,
    otp_url: &str,
    otp_pin: &str,
    baseline: &OtpSnapshot,
    timeout_sec: f64,
) -> Result<String, String> {
    let seen_before: HashSet<String> = baseline.seen_codes.iter().cloned().collect();
    let deadline = Instant::now() + Duration::from_secs_f64(timeout_sec.max(5.0));

    while Instant::now() < deadline {
        if let Ok(snap) =
            fetch_otp_snapshot_since(email, otp_url, otp_pin, Some(baseline.max_id)).await
        {
            if snap.kind == "tuan89" || snap.kind == "tempmail_plus" {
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

    #[test]
    fn builds_tempmail_plus_api_url_with_and_without_pin() {
        let (api1, em1, pin1) = build_tempmail_plus_api_url(
            "mmd7dq8rb6z5b@fexpost.com",
            "https://tempmail.plus/en/?mmd7dq8rb6z5b@fexpost.com",
            "",
        )
        .expect("should recognize tempmail.plus");
        assert_eq!(em1, "mmd7dq8rb6z5b@fexpost.com");
        assert_eq!(pin1, "");
        assert_eq!(
            api1.as_str(),
            "https://tempmail.plus/api/mails?email=mmd7dq8rb6z5b%40fexpost.com&limit=10&epin="
        );

        let (api2, em2, pin2) = build_tempmail_plus_api_url(
            "",
            "https://tempmail.plus/en/?m74rh52zbvdy4@any.pink",
            "9821",
        )
        .expect("should extract email from bare query when param is empty");
        assert_eq!(em2, "m74rh52zbvdy4@any.pink");
        assert_eq!(pin2, "9821");
        assert!(api2.as_str().contains("epin=9821"));
    }

    #[test]
    fn extracts_tempmail_plus_meta_otp_from_subject_and_html_body() {
        let list_json = r#"{
            "first_id": 2382416320,
            "mail_list": [
                {"mail_id": 2382416325, "from_mail": "promo@other.com", "from_name": "Promo", "subject": "Order 123456 confirmed"},
                {"mail_id": 2382416320, "from_mail": "notification@email.meta.com", "from_name": "Meta", "subject": "Use code 673545 to log in"},
                {"mail_id": 2342626598, "from_mail": "notification@email.meta.com", "from_name": "Meta", "subject": "Action needed on your Meta Account"}
            ]
        }"#;
        let (max_id, items) = parse_tempmail_plus_list(list_json);
        assert_eq!(max_id, 2382416325);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0], (2382416325, "123456".to_string(), false));
        assert_eq!(items[1], (2382416320, "673545".to_string(), true));

        let meta_html = r#"<html><head><style>.t{color:#141823}</style></head><body><span>Mon, 28 Dec 2026</span><div>Mã truy cập</div><div style="font-size:24px">673545</div><footer>Menlo Park, CA 94025</footer></body></html>"#;
        assert_eq!(extract_meta_otp_code(meta_html), Some("673545".to_string()));
    }
}
