//! Loopback proxy for pages served by a project's local development server.

use crate::{error, plugin, AppState};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    time::Duration,
};
use tauri::{AppHandle, Manager};

pub fn local_url(value: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(value).map_err(|_| "开发服务地址无效。")?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("开发服务必须使用本机 HTTP 地址，且不能包含账号或片段。".into());
    }
    Ok(url)
}

pub fn start(app: &AppHandle, session_id: &str, entry: &str) -> Result<String, String> {
    let upstream = local_url(entry)?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(error)?;
    listener.set_nonblocking(true).map_err(error)?;
    let port = listener.local_addr().map_err(error)?.port();
    let result = format!(
        "http://127.0.0.1:{port}{}{}",
        upstream.path(),
        upstream.query().map(|query| format!("?{query}")).unwrap_or_default()
    );
    let app = app.clone();
    let session_id = session_id.to_owned();
    std::thread::spawn(move || {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build();
        let Ok(client) = client else { return };
        loop {
            let active = app.state::<AppState>().plugin_sessions.lock()
                .map(|sessions| sessions.contains_key(&session_id)).unwrap_or(false);
            if !active { break; }
            match listener.accept() {
                Ok((stream, _)) => {
                    let (app, upstream, session_id, client) = (app.clone(), upstream.clone(), session_id.clone(), client.clone());
                    std::thread::spawn(move || {
                        let _ = serve(stream, &app, &session_id, port, &upstream, &client);
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(80));
                }
                Err(_) => break,
            }
        }
    });
    Ok(result)
}

fn respond(stream: &mut TcpStream, status: u16, content_type: &str, body: &[u8], head: bool) -> Result<(), String> {
    let reason = if status == 200 { "OK" } else { "Development response" };
    // These allowances are confined to a separate loopback origin for one
    // developer session. Installed plugin responses keep their normal policy.
    let csp = "default-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' http://127.0.0.1:* http://localhost:* http://[::1]:* blob:; style-src 'self' 'unsafe-inline' http://127.0.0.1:* http://localhost:*; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* ws://127.0.0.1:* ws://localhost:* ws://[::1]:*; object-src 'none'; frame-src 'none'; base-uri 'self'";
    write!(stream, "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nContent-Security-Policy: {csp}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n", body.len()).map_err(error)?;
    if !head { stream.write_all(body).map_err(error)?; }
    Ok(())
}

fn serve(mut stream: TcpStream, app: &AppHandle, session_id: &str, port: u16, upstream: &url::Url, client: &reqwest::Client) -> Result<(), String> {
    stream.set_read_timeout(Some(Duration::from_secs(2))).map_err(error)?;
    stream.set_write_timeout(Some(Duration::from_secs(10))).map_err(error)?;
    let mut reader = BufReader::new(stream.try_clone().map_err(error)?);
    let mut line = String::new();
    reader.by_ref().take(8193).read_line(&mut line).map_err(error)?;
    if line.len() > 8192 { return respond(&mut stream, 414, "text/plain", b"Request too large", false); }
    let parts: Vec<_> = line.split_whitespace().collect();
    if parts.len() != 3 || !matches!(parts[0], "GET" | "HEAD") || !parts[1].starts_with('/') || parts[1].starts_with("//") {
        return respond(&mut stream, 405, "text/plain", b"Method not allowed", false);
    }
    let head = parts[0] == "HEAD";
    let target = parts[1].to_owned();
    let mut size = line.len();
    let mut host_matches = false;
    loop {
        line.clear();
        let read = reader.by_ref().take((16385 - size) as u64).read_line(&mut line).map_err(error)?;
        size += read;
        if size > 16384 { return respond(&mut stream, 431, "text/plain", b"Headers too large", head); }
        if read == 0 || line == "\r\n" || line == "\n" { break; }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("host") { host_matches = value.trim() == format!("127.0.0.1:{port}"); }
        }
    }
    if !host_matches || !app.state::<AppState>().plugin_sessions.lock().map_err(error)?.contains_key(session_id) {
        return respond(&mut stream, 404, "text/plain", b"Session expired", head);
    }
    if target.split('?').next() == Some(&format!("/{session_id}/__qtools_state_bridge__.js")) {
        return respond(&mut stream, 200, "text/javascript; charset=utf-8", concat!(include_str!("../../../src/services/scrollbar-visibility.js"), "\n", include_str!("../../../src/services/plugin-state-bridge.js")).as_bytes(), head);
    }
    let destination = upstream.join(&target).map_err(error)?;
    if destination.origin() != upstream.origin() {
        return respond(&mut stream, 403, "text/plain", b"Invalid origin", head);
    }
    let fetched = tauri::async_runtime::block_on(async {
        let response = client.get(destination.clone()).send().await.map_err(error)?;
        let status = response.status().as_u16();
        let content_type = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|header| header.to_str().ok()).unwrap_or("application/octet-stream").to_owned();
        let mut response = response;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(error)? {
            if bytes.len() + chunk.len() > plugin::MAX_UI_FILE_BYTES as usize { return Err("开发资源超过 16 MiB。".to_owned()); }
            bytes.extend_from_slice(&chunk);
        }
        Ok((status, content_type, bytes))
    });
    match fetched {
        Ok((status, content_type, mut bytes)) => {
            if content_type.starts_with("text/html") && status == 200 {
                let html = std::str::from_utf8(&bytes).map_err(error)?;
                bytes = plugin::inject_state_bridge(html, session_id).into_bytes();
            }
            respond(&mut stream, status, &content_type, &bytes, head)
        }
        Err(message) => {
            let message = format!("本地开发服务连接失败，请先在项目目录启动开发服务。\n{message}");
            respond(&mut stream, 502, "text/plain; charset=utf-8", message.as_bytes(), head)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn development_urls_stay_on_loopback() {
        for value in ["http://127.0.0.1:5173/", "http://localhost:5173/app/", "http://[::1]:5173/"] { assert!(local_url(value).is_ok(), "{value}"); }
        for value in ["https://example.com/", "http://127.0.0.1.example.com/", "http://user@localhost/", "file:///C:/app/index.html", "http://localhost/#fragment"] { assert!(local_url(value).is_err(), "{value}"); }
    }
}
