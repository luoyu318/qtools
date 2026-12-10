use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, LOCATION},
    redirect::Policy,
    Body, Client, Method, Response, Url,
};
use std::{
    future::Future,
    io::Write,
    net::SocketAddr,
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::io::AsyncReadExt;

fn parse_url(value: &str) -> Result<Url> {
    if value.len() > 8192 {
        return Err(PluginError::invalid("网址超过长度限制。"));
    }
    let url = Url::parse(value).map_err(|_| PluginError::invalid("网址无效。"))?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(PluginError::invalid(
            "只支持不带用户信息和片段的HTTP/HTTPS网址。",
        ));
    }
    Ok(url)
}
fn request_headers(params: &Value) -> Result<HeaderMap> {
    let mut result = HeaderMap::new();
    if let Some(headers) = params.get("headers") {
        let headers = headers
            .as_object()
            .filter(|headers| headers.len() <= 32)
            .ok_or_else(|| PluginError::invalid("请求头无效或超过32项。"))?;
        let mut bytes = 0;
        for (name, value) in headers {
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| PluginError::invalid("请求头名称无效。"))?;
            if matches!(
                name.as_str(),
                "host"
                    | "connection"
                    | "content-length"
                    | "transfer-encoding"
                    | "proxy-authorization"
                    | "proxy-authenticate"
                    | "upgrade"
                    | "te"
                    | "trailer"
            ) {
                return Err(PluginError::invalid("不允许设置连接、代理或Cookie请求头。"));
            }
            let value = value
                .as_str()
                .ok_or_else(|| PluginError::invalid("请求头值必须为字符串。"))?;
            bytes += value.len() + name.as_str().len();
            if bytes > 16 * 1024 {
                return Err(PluginError::new("E_TOO_LARGE", "请求头超过16 KB。"));
            }
            result.insert(
                name,
                HeaderValue::from_str(value).map_err(|_| PluginError::invalid("请求头值无效。"))?,
            );
        }
    }
    Ok(result)
}
fn network_runtime() -> Result<&'static tokio::runtime::Runtime> {
    static RUNTIME: OnceLock<Result<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .max_blocking_threads(8)
                .enable_all()
                .thread_name("qtools-plugin-network")
                .build()
                .map_err(|_| PluginError::new("E_INTERNAL", "无法启动网络任务运行时。"))
        })
        .as_ref()
        .map_err(Clone::clone)
}
fn upload_body(
    file: std::fs::File,
    size: u64,
    auth: Vec<Authorization>,
    cancel: Arc<AtomicBool>,
) -> Body {
    let file = tokio::fs::File::from_std(file);
    let stream = futures_util::stream::try_unfold(
        (file, size, auth, cancel),
        |(mut file, remaining, auth, cancel)| async move {
            if cancel.load(Ordering::SeqCst) || auth.iter().any(|auth| auth.check().is_err()) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "request cancelled or revoked",
                ));
            }
            if remaining == 0 {
                return Ok(None);
            }
            let mut buffer = vec![0; CHUNK_BYTES.min(remaining as usize)];
            let count = file.read(&mut buffer).await?;
            buffer.truncate(count);
            if count == 0 {
                return Ok(None);
            }
            Ok(Some((
                buffer,
                (file, remaining.saturating_sub(count as u64), auth, cancel),
            )))
        },
    );
    Body::wrap_stream(stream)
}
async fn guarded<T>(
    future: impl Future<Output = Result<T>>,
    task: &TaskGuard,
    auth: &[Authorization],
    deadline: Instant,
) -> Result<T> {
    task.check()?;
    for auth in auth {
        auth.check()?;
    }
    tokio::select! {
        biased;
        error=monitor(task,auth,deadline)=>Err(error),
        result=future=>{task.check()?;for auth in auth{auth.check()?;}result}
    }
}
async fn monitor(task: &TaskGuard, auth: &[Authorization], deadline: Instant) -> PluginError {
    loop {
        if let Err(error) = task.check() {
            return error;
        }
        for auth in auth {
            if let Err(error) = auth.check() {
                return error;
            }
        }
        if Instant::now() >= deadline {
            return PluginError::new("E_TIMEOUT", "网络请求超时。");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
impl PluginHost {
    pub(super) fn network_dispatch(
        &self,
        identity: &Identity,
        method: &str,
        params: &Value,
    ) -> Result<Value> {
        if method == "network.readChunk" {
            return self.read_transfer_chunk(identity, params);
        }
        if method == "network.close" {
            return self.files_dispatch(identity, "fs.close", params);
        }
        if !matches!(
            method,
            "network.request" | "network.upload" | "network.download"
        ) {
            return Err(PluginError::new("E_UNSUPPORTED", "未支持的网络接口。"));
        }
        network_runtime()?.block_on(self.network_async(identity, method, params))
    }
    async fn network_async(
        &self,
        identity: &Identity,
        method: &str,
        params: &Value,
    ) -> Result<Value> {
        let mut url = parse_url(string(params, "url")?)?;
        let mut verb = params
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or(if method == "network.upload" {
                "POST"
            } else {
                "GET"
            })
            .to_string();
        let mut headers = request_headers(params)?;
        let task = self.begin_task(identity, method, params)?;
        let timeout = params
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(30_000);
        if !(100..=120_000).contains(&timeout) {
            return Err(PluginError::invalid("请求超时必须为100至120000毫秒。"));
        }
        let deadline = Instant::now() + Duration::from_millis(timeout);
        let mut body = match params.get("body") {
            Some(Value::String(body)) => {
                if params.get("encoding").and_then(Value::as_str) == Some("base64") {
                    BASE64
                        .decode(body)
                        .map_err(|_| PluginError::invalid("请求正文编码无效。"))?
                } else {
                    body.as_bytes().to_vec()
                }
            }
            Some(Value::Null) | None => Vec::new(),
            _ => return Err(PluginError::invalid("请求正文必须是字符串。")),
        };
        if body.len() > CHUNK_BYTES {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "请求正文超过64 KB，请使用授权文件上传。",
            ));
        }
        let mut auths: Vec<Authorization> =
            vec![self.authorize(identity, "network.request", params)?];
        if let Some(credential) = params.get("credentialId").and_then(Value::as_str) {
            let auth = self.acquire(identity, "credentials.use", |scope| {
                scope
                    .get("credentialIds")
                    .and_then(Value::as_array)
                    .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(credential)))
            })?;
            let (name, value) =
                self.credential_header(identity, credential, &url.origin().ascii_serialization())?;
            headers.insert(name, value);
            auths.push(auth);
        }
        let mut response = None;
        for redirect in 0..=5 {
            task.check()?;
            if Instant::now() >= deadline {
                return Err(PluginError::new("E_TIMEOUT", "网络请求超时。"));
            }
            // Resolve and pin DNS answers for stable request identity; all address ranges are usable.
            let host = url.host_str().unwrap();
            let port = url.port_or_known_default().unwrap();
            let addresses = resolve(host, port, &task, &auths, deadline).await?;
            let client = build_client(
                host,
                &addresses,
                deadline.saturating_duration_since(Instant::now()),
            )?;
            let parsed_method = Method::from_bytes(verb.as_bytes())
                .map_err(|_| PluginError::invalid("请求方法无效。"))?;
            let mut request = client
                .request(parsed_method, url.clone())
                .headers(headers.clone());
            if method == "network.upload" {
                let (mut checked, file_auth) =
                    self.file_authorization(identity, "fs.read", string(params, "path")?, false)?;
                let file = checked.file.take().unwrap();
                let size = file.metadata().map_err(PluginError::io)?.len();
                if size > MAX_TRANSFER_BYTES {
                    return Err(PluginError::new("E_TOO_LARGE", "上传文件不能超过256 MB。"));
                }
                auths.extend(file_auth);
                request = request
                    .header(reqwest::header::CONTENT_LENGTH, size)
                    .body(upload_body(file, size, auths.clone(), task.cancel.clone()));
                // Keep locked ancestor handles alive until the upload completes.
                let current = guarded(
                    async { request.send().await.map_err(network_error) },
                    &task,
                    &auths,
                    deadline,
                )
                .await?;
                drop(checked);
                response = Some(current);
            } else {
                response = Some(
                    guarded(
                        async {
                            request
                                .body(body.clone())
                                .send()
                                .await
                                .map_err(network_error)
                        },
                        &task,
                        &auths,
                        deadline,
                    )
                    .await?,
                );
            }
            task.check()?;
            for auth in &auths {
                auth.check()?;
            }
            let current = response.as_ref().unwrap();
            if !matches!(current.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                break;
            }
            if redirect == 5 {
                return Err(PluginError::new("E_TOO_LARGE", "网络跳转超过5次。"));
            }
            let Some(location) = current.headers().get(LOCATION) else {
                break;
            };
            let location = location
                .to_str()
                .map_err(|_| PluginError::invalid("跳转地址无效。"))?;
            let next = parse_url(
                url.join(location)
                    .map_err(|_| PluginError::invalid("跳转地址无效。"))?
                    .as_str(),
            )?;
            if next.origin() != url.origin() {
                // Any custom header may hold a secret; none crosses an origin boundary.
                headers.clear();
            }
            if current.status().as_u16() == 303
                || matches!(current.status().as_u16(), 301 | 302) && verb == "POST"
            {
                verb = "GET".into();
                body.clear();
                headers.remove(reqwest::header::CONTENT_TYPE);
            }
            url = next;
        }
        let mut response =
            response.ok_or_else(|| PluginError::new("E_INTERNAL", "网络响应为空。"))?;
        let mut response_headers = serde_json::Map::new();
        let mut header_bytes = 0;
        for (name, value) in response.headers() {
            if matches!(
                name.as_str(),
                "set-cookie" | "www-authenticate" | "proxy-authenticate"
            ) {
                continue;
            }
            if let Ok(value) = value.to_str() {
                header_bytes += name.as_str().len() + value.len();
                if header_bytes <= 16 * 1024 {
                    response_headers.insert(name.to_string(), Value::String(value.into()));
                }
            }
        }
        let status = response.status().as_u16();
        let max = if method == "network.download" {
            MAX_TRANSFER_BYTES
        } else {
            CHUNK_BYTES as u64
        };
        if response.content_length().is_some_and(|length| length > max) {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "响应超出限制，请使用下载分块接口。",
            ));
        }
        if method == "network.download" {
            let temporary = self
                .core
                .directory
                .join(format!(".download-{}.tmp", token()?));
            let mut file = super::files::private_file(&temporary)?;
            let result = read_response(&mut response, max, &task, &auths, deadline, |bytes| {
                file.write_all(bytes).map_err(PluginError::io)
            })
            .await;
            let size = match result {
                Ok(size) => size,
                Err(error) => {
                    drop(file);
                    let _ = fs::remove_file(&temporary);
                    return Err(error);
                }
            };
            file.sync_all().map_err(PluginError::io)?;
            let mut transfer = self.store_download(identity, file, temporary, size, auths)?;
            transfer["status"] = json!(status);
            transfer["headers"] = Value::Object(response_headers);
            return Ok(transfer);
        }
        let mut bytes = Vec::new();
        read_response(&mut response, max, &task, &auths, deadline, |chunk| {
            bytes.extend_from_slice(chunk);
            Ok(())
        })
        .await?;
        let encoding = params
            .get("responseEncoding")
            .and_then(Value::as_str)
            .unwrap_or("utf8");
        let data = match encoding {
            "utf8" => String::from_utf8(bytes).map_err(|_| {
                PluginError::invalid("响应不是UTF-8，请指定responseEncoding:base64。")
            })?,
            "base64" => BASE64.encode(bytes),
            _ => return Err(PluginError::invalid("响应编码无效。")),
        };
        Ok(json!({"status":status,"headers":response_headers,"data":data,"encoding":encoding}))
    }
}
async fn resolve(
    host: &str,
    port: u16,
    task: &TaskGuard,
    auth: &[Authorization],
    deadline: Instant,
) -> Result<Vec<SocketAddr>> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let addresses: Vec<_> = guarded(
        async {
            tokio::net::lookup_host((host, port))
                .await
                .map(|addresses| addresses.take(33).collect::<Vec<_>>())
                .map_err(|_| PluginError::new("E_NETWORK", "无法解析网络主机。"))
        },
        task,
        auth,
        deadline,
    )
    .await?;
    if addresses.is_empty() || addresses.len() > 32 {
        return Err(PluginError::new("E_NETWORK", "DNS地址数量无效。"));
    }
    Ok(addresses)
}
fn build_client(host: &str, addresses: &[SocketAddr], timeout: Duration) -> Result<Client> {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10).min(timeout))
        .timeout(timeout)
        .resolve_to_addrs(
            host.trim_start_matches('[').trim_end_matches(']'),
            addresses,
        )
        .build()
        .map_err(network_error)
}
fn network_error(error: reqwest::Error) -> PluginError {
    // reqwest errors may contain URL queries or credentials. Keep only the category.
    if error.is_timeout() {
        PluginError::new("E_TIMEOUT", "网络请求超时。")
    } else {
        PluginError::new("E_NETWORK", "网络请求失败，请检查目标服务与授权范围。")
    }
}
async fn read_response(
    response: &mut Response,
    max: u64,
    task: &TaskGuard,
    auth: &[Authorization],
    deadline: Instant,
    mut accept: impl FnMut(&[u8]) -> Result<()>,
) -> Result<u64> {
    let mut total = 0;
    loop {
        task.check()?;
        for auth in auth {
            auth.check()?;
        }
        let Some(bytes) = guarded(
            async { response.chunk().await.map_err(network_error) },
            task,
            auth,
            deadline,
        )
        .await?
        else {
            break;
        };
        total += bytes.len() as u64;
        if total > max {
            return Err(PluginError::new("E_TOO_LARGE", "响应超过大小限制。"));
        }
        for chunk in bytes.chunks(CHUNK_BYTES) {
            task.check()?;
            for auth in auth {
                auth.check()?;
            }
            accept(chunk)?;
        }
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transport_owned_headers_and_userinfo_are_rejected_but_cookie_is_available() {
        assert!(parse_url("https://user@example.com").is_err());
        assert!(parse_url("file:///C:/Windows").is_err());
        assert!(request_headers(&json!({"headers":{"Proxy-Authorization":"secret"}})).is_err());
        assert!(request_headers(&json!({"headers":{"Host":"127.0.0.1"}})).is_err());
        assert_eq!(
            request_headers(&json!({"headers":{"Cookie":"x=y"}})).unwrap()["Cookie"],
            "x=y"
        );
    }
}
