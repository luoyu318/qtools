use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use reqwest::header::{HeaderName, HeaderValue};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credential {
    plugin_id: String,
    package_hash: String,
    credential_id: String,
    origin: String,
    header_name: String,
    protected: String,
}

impl PluginHost {
    /// Called only by the host settings UI. Never exposed through plugin dispatch.
    pub fn set_credential(
        &self,
        identity: &Identity,
        credential_id: &str,
        origin: &str,
        header_name: &str,
        secret: &str,
    ) -> Result<()> {
        let _lock = self
            .core
            .credential_lock
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据锁不可用。"))?;
        if credential_id.is_empty()
            || credential_id.len() > 128
            || !credential_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
            || secret.is_empty()
            || secret.len() > 16 * 1024
        {
            return Err(PluginError::invalid("凭据名称或长度无效。"));
        }
        let url =
            reqwest::Url::parse(origin).map_err(|_| PluginError::invalid("凭据服务地址无效。"))?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(PluginError::invalid(
                "凭据只能绑定不含路径和参数的HTTPS源。",
            ));
        }
        let name = HeaderName::from_bytes(header_name.as_bytes())
            .map_err(|_| PluginError::invalid("凭据请求头无效。"))?;
        if !matches!(
            name.as_str(),
            "authorization" | "x-api-key" | "api-key" | "x-auth-token"
        ) {
            return Err(PluginError::invalid(
                "托管凭据只支持Authorization或API密钥请求头。",
            ));
        }
        HeaderValue::from_str(secret).map_err(|_| PluginError::invalid("凭据含无效字符。"))?;
        let protected = protect(secret.as_bytes())?;
        let mut credentials = self.load_credentials()?;
        credentials.retain(|entry| {
            entry.plugin_id != identity.plugin_id || entry.credential_id != credential_id
        });
        credentials.push(Credential {
            plugin_id: identity.plugin_id.clone(),
            package_hash: identity.package_hash.clone(),
            credential_id: credential_id.into(),
            origin: url.origin().ascii_serialization(),
            header_name: name.to_string(),
            protected: BASE64.encode(protected),
        });
        self.save_credentials(&credentials)
    }
    pub fn list_credentials(&self, plugin_id: &str) -> Result<Value> {
        let _lock = self
            .core
            .credential_lock
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据锁不可用。"))?;
        Ok(json!(self.load_credentials()?.iter().filter(|entry|entry.plugin_id==plugin_id).map(|entry|json!({"credentialId":entry.credential_id,"origin":entry.origin,"headerName":entry.header_name,"packageHash":entry.package_hash})).collect::<Vec<_>>()))
    }
    pub fn delete_credential(&self, plugin_id: &str, credential_id: &str) -> Result<()> {
        let _lock = self
            .core
            .credential_lock
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据锁不可用。"))?;
        let mut credentials = self.load_credentials()?;
        credentials
            .retain(|entry| entry.plugin_id != plugin_id || entry.credential_id != credential_id);
        self.save_credentials(&credentials)
    }
    pub(super) fn remove_credentials(&self, plugin_id: &str) -> Result<()> {
        let _lock = self
            .core
            .credential_lock
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据锁不可用。"))?;
        let mut credentials = self.load_credentials()?;
        credentials.retain(|entry| entry.plugin_id != plugin_id);
        self.save_credentials(&credentials)
    }
    pub(super) fn credential_header(
        &self,
        identity: &Identity,
        credential_id: &str,
        origin: &str,
    ) -> Result<(HeaderName, HeaderValue)> {
        let _lock = self
            .core
            .credential_lock
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据锁不可用。"))?;
        let credentials = self.load_credentials()?;
        let credential = credentials
            .iter()
            .find(|entry| {
                entry.plugin_id == identity.plugin_id
                    && entry.package_hash == identity.package_hash
                    && entry.credential_id == credential_id
                    && entry.origin == origin
            })
            .ok_or_else(|| PluginError::denied("凭据不存在、代码已更新或目标源与凭据不匹配。"))?;
        let encrypted = BASE64
            .decode(&credential.protected)
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据记录损坏。"))?;
        let mut secret = unprotect(&encrypted)?;
        let value = HeaderValue::from_bytes(&secret)
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据记录无效。"));
        secret.fill(0);
        Ok((
            HeaderName::from_bytes(credential.header_name.as_bytes())
                .map_err(|_| PluginError::new("E_INTERNAL", "凭据请求头记录无效。"))?,
            value?,
        ))
    }
    fn load_credentials(&self) -> Result<Vec<Credential>> {
        let path = self.core.directory.join("credentials.json");
        if !path.exists() {
            return Ok(vec![]);
        }
        let bytes = fs::read(path).map_err(PluginError::io)?;
        if bytes.len() > 1024 * 1024 {
            return Err(PluginError::new("E_TOO_LARGE", "凭据记录超过限制。"));
        }
        serde_json::from_slice(&bytes).map_err(|_| PluginError::new("E_INTERNAL", "凭据记录损坏。"))
    }
    fn save_credentials(&self, credentials: &[Credential]) -> Result<()> {
        let temporary = self
            .core
            .directory
            .join(format!(".credentials-{}.tmp", token()?));
        let bytes = serde_json::to_vec(credentials)
            .map_err(|_| PluginError::new("E_INTERNAL", "凭据记录无效。"))?;
        fs::write(&temporary, bytes).map_err(PluginError::io)?;
        let result =
            super::files::replace_file(&temporary, &self.core.directory.join("credentials.json"));
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }
}
#[cfg(windows)]
fn crypt(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>> {
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::{LocalFree, HLOCAL},
            Security::Cryptography::{
                CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
            },
        },
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(|_| PluginError::new("E_INTERNAL", "无法访问当前Windows用户的加密凭据。"))?;
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize).fill(0);
        let _ = LocalFree(Some(HLOCAL(output.pbData as *mut _)));
        Ok(result)
    }
}
#[cfg(windows)]
pub(super) fn protect(bytes: &[u8]) -> Result<Vec<u8>> {
    crypt(bytes, true)
}
#[cfg(windows)]
pub(super) fn unprotect(bytes: &[u8]) -> Result<Vec<u8>> {
    crypt(bytes, false)
}
#[cfg(not(windows))]
pub(super) fn protect(_bytes: &[u8]) -> Result<Vec<u8>> {
    Err(PluginError::new(
        "E_UNSUPPORTED",
        "此构建尚未接入系统凭据保险库。",
    ))
}
#[cfg(not(windows))]
pub(super) fn unprotect(_bytes: &[u8]) -> Result<Vec<u8>> {
    Err(PluginError::new(
        "E_UNSUPPORTED",
        "此构建尚未接入系统凭据保险库。",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn dpapi_round_trip_does_not_save_plaintext() {
        let secret = b"test-credential-value";
        let encrypted = protect(secret).unwrap();
        assert_ne!(&encrypted, secret);
        assert_eq!(unprotect(&encrypted).unwrap(), secret);
    }
}
