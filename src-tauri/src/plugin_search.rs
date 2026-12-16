use crate::{
    model::{PluginSearchResponse, PluginSearchResult},
    plugin,
    search_dispatch::SearchTicket,
    AppState,
};
use futures_util::{stream::FuturesUnordered, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::Mutex,
    time::Duration,
};
use tauri::{Manager, WebviewWindow};

const MAX_PROVIDERS: usize = 16;
const MAX_RESULTS: usize = 32;
const RESULT_TTL: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_millis(750);
const CANCELLATION_POLL: Duration = Duration::from_millis(15);

#[derive(Clone)]
pub struct CachedResult {
    ticket: SearchTicket,
    plugin_id: String,
    package_hash: String,
    backend_instance: String,
    provider_id: String,
    query: String,
    result: ProviderResult,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProviderResult {
    id: String,
    title: String,
    #[serde(default)]
    subtitle: String,
    #[serde(default)]
    completion: Option<String>,
    #[serde(default)]
    data: Value,
}

#[derive(Default)]
pub struct Results(Mutex<ResultState>);

#[derive(Default)]
struct ResultState {
    ticket: Option<SearchTicket>,
    expires_at: Option<tokio::time::Instant>,
    entries: HashMap<String, CachedResult>,
}

impl Results {
    fn begin_query(&self, ticket: SearchTicket) -> Result<bool, String> {
        let mut state = self.0.lock().map_err(|error| error.to_string())?;
        state.expire_if_needed(tokio::time::Instant::now());
        if state.ticket == Some(ticket) {
            return Ok(false);
        }
        state.ticket = Some(ticket);
        state.expires_at = None;
        state.entries.clear();
        Ok(true)
    }

    fn publish(
        &self,
        ticket: SearchTicket,
        entries: HashMap<String, CachedResult>,
    ) -> Result<bool, String> {
        let mut state = self.0.lock().map_err(|error| error.to_string())?;
        state.expire_if_needed(tokio::time::Instant::now());
        if state.ticket != Some(ticket) {
            return Ok(false);
        }
        state.entries = entries;
        state.expires_at =
            (!state.entries.is_empty()).then(|| tokio::time::Instant::now() + RESULT_TTL);
        Ok(true)
    }

    fn take(&self, ticket: SearchTicket, entry_id: &str) -> Result<Option<CachedResult>, String> {
        if entry_id.len() != 48
            || !entry_id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Ok(None);
        }
        let mut state = self.0.lock().map_err(|error| error.to_string())?;
        state.expire_if_needed(tokio::time::Instant::now());
        if state.ticket != Some(ticket) {
            return Ok(None);
        }
        Ok(state
            .entries
            .remove(entry_id)
            .filter(|entry| entry.ticket == ticket))
    }
}

impl ResultState {
    fn expire_if_needed(&mut self, now: tokio::time::Instant) {
        if self.expires_at.is_some_and(|expires_at| expires_at <= now) {
            self.entries.clear();
            self.expires_at = None;
        }
    }
}

pub fn matches(provider: &plugin::PluginSearchProvider, query: &str) -> bool {
    let query = query.trim();
    if query.is_empty() {
        return false;
    }
    let keyword = query.split_whitespace().next().unwrap_or_default();
    provider
        .keywords
        .iter()
        .any(|declared| declared.get(..keyword.len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case(keyword)))
        || provider
            .patterns
            .iter()
            .any(|pattern| regex::Regex::new(pattern).is_ok_and(|rule| rule.is_match(query)))
}

fn backend_is_eligible(
    manifest: &plugin::ManifestV1,
    enabled: bool,
    backend_running: bool,
) -> bool {
    manifest.manifest_version == 3 && enabled && manifest.persistent() && backend_running
}

fn parse_results(value: Value) -> Result<Vec<ProviderResult>, String> {
    let results: Vec<ProviderResult> =
        serde_json::from_value(value).map_err(|_| "搜索提供者必须返回结果数组。")?;
    if results.len() > 8 {
        return Err("每个搜索提供者最多返回 8 项结果。".into());
    }
    let mut ids = HashSet::new();
    for result in &results {
        if result.id.is_empty()
            || result.id.len() > 80
            || result.id.chars().any(char::is_control)
            || !ids.insert(&result.id)
            || result.title.trim().is_empty()
            || result.title.chars().count() > 128
            || result.subtitle.chars().count() > 256
            || result.completion.as_ref().is_some_and(|completion| {
                completion.encode_utf16().count() > 239
                    || completion.trim().is_empty()
                    || completion.starts_with(':')
                    || completion.starts_with('：')
                    || completion.chars().any(char::is_control)
                    || !result.data.is_null()
            })
            || serde_json::to_vec(&result.data)
                .map_err(|error| error.to_string())?
                .len()
                > 16 * 1024
        {
            return Err("搜索结果字段无效或超出大小限制。".into());
        }
    }
    Ok(results)
}

fn opaque_entry_id() -> Result<String, String> {
    let mut bytes = [0_u8; 24];
    getrandom::fill(&mut bytes).map_err(|_| "无法生成动态搜索结果标识。".to_string())?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

async fn await_current<F>(
    is_current: impl Fn() -> bool,
    call: F,
    timeout: Duration,
) -> Result<Value, String>
where
    F: Future<Output = Result<Value, String>>,
{
    if !is_current() {
        return Err("搜索请求已过期。".into());
    }
    tokio::pin!(call);
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    loop {
        if !is_current() {
            return Err("搜索请求已过期。".into());
        }
        tokio::select! {
            result = &mut call => return if is_current() { result } else { Err("搜索请求已过期。".into()) },
            _ = &mut deadline => return Err("插件搜索超时。".into()),
            _ = tokio::time::sleep(CANCELLATION_POLL) => {}
        }
    }
}

async fn current_call(
    app: &tauri::AppHandle,
    ticket: SearchTicket,
    plugin_id: &str,
    package_hash: &str,
    backend_instance: &str,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let call = state.plugin_runtime.invoke_existing_instance(
        app,
        plugin_id,
        package_hash,
        backend_instance,
        method,
        params,
    );
    await_current(
        || state.search_dispatch.is_current(ticket),
        call,
        REQUEST_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub async fn query_plugin_search(
    app: tauri::AppHandle,
    window: WebviewWindow,
    query: String,
    session_id: u64,
    request_id: u64,
) -> Result<PluginSearchResponse, String> {
    crate::host(&window)?;
    if query.len() > 1024 {
        return Err("搜索词过长。".into());
    }
    let state = app.state::<AppState>();
    let ticket = state
        .search_dispatch
        .with_current(session_id, request_id, |ticket| ticket)
        .ok_or("搜索请求已过期。")?;
    state
        .search_dispatch
        .commit(ticket, || state.plugin_search_results.begin_query(ticket))
        .ok_or("搜索请求已过期。")??
        .then_some(())
        .ok_or("动态搜索查询已处理。")?;
    let running_plugins = state
        .plugin_runtime
        .statuses()
        .into_iter()
        .filter(|status| status.status == "running")
        .map(|status| status.plugin_id)
        .collect::<HashSet<_>>();
    let rows = state.database.lock().map_err(crate::error)?.plugins()?;
    let mut providers = Vec::new();
    for row in rows
        .into_iter()
        .filter(|row| row.enabled && running_plugins.contains(&row.id))
    {
        let Ok(manifest) = serde_json::from_str::<plugin::ManifestV1>(&row.manifest) else {
            continue;
        };
        if !backend_is_eligible(&manifest, row.enabled, running_plugins.contains(&row.id)) {
            continue;
        }
        let Ok(backend_instance) = state
            .plugin_runtime
            .current_instance(&row.id, &row.package_hash)
        else {
            continue;
        };
        for provider in manifest.contributes.search_providers {
            if providers.len() < MAX_PROVIDERS && matches(&provider, &query) {
                providers.push((
                    row.id.clone(),
                    row.package_hash.clone(),
                    backend_instance.clone(),
                    provider,
                ));
            }
        }
    }
    let mut pending = FuturesUnordered::new();
    for (order, (plugin_id, package_hash, backend_instance, provider)) in
        providers.into_iter().enumerate()
    {
        let app = app.clone();
        let query = query.clone();
        pending.push(async move {
            let value = current_call(
                &app,
                ticket,
                &plugin_id,
                &package_hash,
                &backend_instance,
                &format!("search.query.{}", provider.id),
                json!({"query":query}),
            )
            .await?;
            Ok::<_, String>((
                order,
                plugin_id,
                package_hash,
                backend_instance,
                provider.id,
                parse_results(value)?,
            ))
        });
    }
    let mut completed = Vec::new();
    while let Some(result) = pending.next().await {
        if let Ok(result) = result {
            completed.push(result);
        }
    }
    completed.sort_by_key(|(order, ..)| *order);
    let mut public = Vec::new();
    let mut cached = HashMap::new();
    for (_, plugin_id, package_hash, backend_instance, provider_id, results) in completed {
        for result in results {
            if public.len() >= MAX_RESULTS {
                break;
            }
            if let Some(completion) = result.completion.clone() {
                public.push(PluginSearchResult {
                    entry_id: None,
                    completion: Some(completion),
                    title: result.title,
                    subtitle: result.subtitle,
                });
                continue;
            }
            let entry_id = loop {
                let candidate = opaque_entry_id()?;
                if !cached.contains_key(&candidate) {
                    break candidate;
                }
            };
            public.push(PluginSearchResult {
                entry_id: Some(entry_id.clone()),
                completion: None,
                title: result.title.clone(),
                subtitle: result.subtitle.clone(),
            });
            cached.insert(
                entry_id,
                CachedResult {
                    ticket,
                    plugin_id: plugin_id.clone(),
                    package_hash: package_hash.clone(),
                    backend_instance: backend_instance.clone(),
                    provider_id: provider_id.clone(),
                    query: query.clone(),
                    result,
                },
            );
        }
    }
    state
        .search_dispatch
        .commit(ticket, || {
            state.plugin_search_results.publish(ticket, cached)
        })
        .ok_or("搜索请求已过期。")??
        .then_some(())
        .ok_or("搜索请求已过期。")?;
    Ok(PluginSearchResponse {
        session_id,
        request_id,
        results: public,
    })
}

#[tauri::command]
pub async fn execute_plugin_search_result(
    app: tauri::AppHandle,
    window: WebviewWindow,
    entry_id: String,
    session_id: u64,
    request_id: u64,
) -> Result<Value, String> {
    crate::host(&window)?;
    let state = app.state::<AppState>();
    let selected = state
        .search_dispatch
        .with_current(session_id, request_id, |ticket| {
            state.plugin_search_results.take(ticket, &entry_id)
        })
        .ok_or("搜索请求已过期。")??;
    let selected = selected.ok_or("搜索结果已过期或已执行。")?;
    let row = state
        .database
        .lock()
        .map_err(crate::error)?
        .plugin(&selected.plugin_id)?
        .ok_or("插件已卸载。")?;
    let manifest: plugin::ManifestV1 = serde_json::from_str(&row.manifest).map_err(crate::error)?;
    if row.package_hash != selected.package_hash
        || !backend_is_eligible(&manifest, row.enabled, true)
        || !manifest
            .contributes
            .search_providers
            .iter()
            .any(|provider| provider.id == selected.provider_id)
    {
        return Err("插件搜索结果已失效，请重新搜索。".into());
    }
    state
        .plugin_runtime
        .invoke_existing_instance(
            &app,
            &selected.plugin_id,
            &selected.package_hash,
            &selected.backend_instance,
            &format!("search.execute.{}", selected.provider_id),
            json!({"query":selected.query,"id":selected.result.id,"data":selected.result.data}),
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search_dispatch::SearchDispatch;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Barrier,
    };

    fn cached(ticket: SearchTicket, id: &str) -> CachedResult {
        CachedResult {
            ticket,
            plugin_id: "dev.example.search".into(),
            package_hash: "package-hash".into(),
            backend_instance: "node-original-instance".into(),
            provider_id: "calculator".into(),
            query: "12*35".into(),
            result: ProviderResult {
                id: id.into(),
                title: "420".into(),
                subtitle: String::new(),
                completion: None,
                data: json!({"value":420}),
            },
        }
    }

    fn search_manifest() -> plugin::ManifestV1 {
        serde_json::from_value(json!({
            "manifestVersion":3,
            "id":"dev.example.search",
            "version":"1.0.0",
            "name":"Search",
            "engines":{"qtools":">=0.4.2"},
            "backend":"backend/index.cjs",
            "lifecycle":"persistent",
            "contributes":{"commands":[]}
        }))
        .unwrap()
    }

    struct DropSignal(Arc<AtomicBool>);

    impl Drop for DropSignal {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn providers_only_receive_declared_prefixes_or_patterns() {
        let provider = plugin::PluginSearchProvider {
            id: "translate".into(),
            title: "Translate".into(),
            keywords: vec!["fy".into(), "qtlab".into()],
            patterns: vec!["^[0-9]+[+*][0-9]+$".into()],
        };
        assert!(matches(&provider, "FY hello"));
        assert!(matches(&provider, "qtl"));
        assert!(matches(&provider, "QT"));
        assert!(matches(&provider, "QTLAB upper text"));
        assert!(matches(&provider, "12*35"));
        assert!(matches(&provider, " \tFY\thello\n"));
        for query in ["", " \t\n", "fly hello", "my private query", "fyhello", "qtlabx"] {
            assert!(!matches(&provider, query));
        }
        let invalid_pattern = plugin::PluginSearchProvider {
            id: "invalid".into(),
            title: "Invalid".into(),
            keywords: Vec::new(),
            patterns: vec!["[".into()],
        };
        assert!(!matches(&invalid_pattern, "private query"));
    }

    #[test]
    fn only_enabled_persistent_v3_plugins_with_running_backends_are_eligible() {
        let mut manifest = search_manifest();
        assert!(backend_is_eligible(&manifest, true, true));
        assert!(!backend_is_eligible(&manifest, false, true));
        assert!(!backend_is_eligible(&manifest, true, false));
        manifest.lifecycle = Some("on-demand".into());
        assert!(!backend_is_eligible(&manifest, true, true));
        manifest.lifecycle = Some("persistent".into());
        manifest.manifest_version = 2;
        assert!(!backend_is_eligible(&manifest, true, true));
        manifest.manifest_version = 3;
        manifest.backend = None;
        assert!(!backend_is_eligible(&manifest, true, true));
    }

    #[test]
    fn results_are_bounded_and_cannot_supply_executable_methods() {
        assert!(parse_results(json!([{"id":"one","title":"420","data":{"value":420}}])).is_ok());
        assert!(parse_results(json!([{"id":"upper","title":"upper","completion":"qtlab upper "}])).is_ok());
        assert!(parse_results(json!([{"id":"one","title":"420","method":"shell.open"}])).is_err());
        assert!(parse_results(json!([{"id":"one","title":""}])).is_err());
        assert!(parse_results(
            json!([{"id":"one","title":"420"},{"id":"one","title":"Duplicate"}])
        )
        .is_err());
        assert!(
            parse_results(json!([{"id":"one","title":"420","data":"x".repeat(16*1024)}])).is_err()
        );
        assert!(parse_results(Value::Array(
            (0..9)
                .map(|index| json!({"id":index.to_string(),"title":"result"}))
                .collect()
        ))
        .is_err());
        for result in [
            json!({"id":"","title":"420"}),
            json!({"id":"x".repeat(81),"title":"420"}),
            json!({"id":"line\nbreak","title":"420"}),
            json!({"id":"one","title":" \t"}),
            json!({"id":"one","title":"界".repeat(129)}),
            json!({"id":"one","title":"420","subtitle":"界".repeat(257)}),
            json!({"id":"upper","title":"upper","completion":"qtlab\nupper"}),
            json!({"id":"upper","title":"upper","completion":"x".repeat(240)}),
            json!({"id":"upper","title":"upper","completion":":qtlab upper"}),
            json!({"id":"upper","title":"upper","completion":"qtlab upper","data":{"value":"unexpected"}}),
        ] {
            assert!(parse_results(json!([result])).is_err());
        }
        assert!(parse_results(json!([{"id":"x".repeat(80),"title":"界".repeat(128),"subtitle":"界".repeat(256),"data":"x".repeat(16*1024-2)}])).is_ok());
        assert!(parse_results(Value::Null).is_err());
        assert!(parse_results(json!({"results":[]})).is_err());
        assert!(parse_results(json!([])).is_ok());
    }

    #[test]
    fn omitted_result_data_defaults_to_json_null() {
        for value in [
            json!([{"id":"one","title":"420"}]),
            json!([{"id":"one","title":"420","data":null}]),
        ] {
            let results = parse_results(value).unwrap();
            assert_eq!(results[0].data, Value::Null);
        }
    }

    #[test]
    fn result_identifiers_are_random_opaque_tokens() {
        let identifiers: Vec<String> = (0..16).map(|_| opaque_entry_id().unwrap()).collect();
        assert!(identifiers.iter().all(|identifier| identifier.len() == 48
            && identifier.bytes().all(|byte| byte.is_ascii_hexdigit())));
        assert_eq!(
            identifiers.iter().collect::<HashSet<_>>().len(),
            identifiers.len()
        );
    }

    #[test]
    fn result_tokens_are_single_use_without_consuming_sibling_results() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let ticket = dispatch.begin(session, 1).unwrap();
        let results = Results::default();
        let first_id = opaque_entry_id().unwrap();
        let second_id = opaque_entry_id().unwrap();
        assert!(results.begin_query(ticket).unwrap());
        assert!(results
            .publish(
                ticket,
                HashMap::from([
                    (first_id.clone(), cached(ticket, "first")),
                    (second_id.clone(), cached(ticket, "second")),
                ])
            )
            .unwrap());
        assert!(results.take(ticket, "forged").unwrap().is_none());
        let first = results.take(ticket, &first_id).unwrap().unwrap();
        assert_eq!(first.result.id, "first");
        assert_eq!(first.backend_instance, "node-original-instance");
        assert!(results.take(ticket, &first_id).unwrap().is_none());
        assert_eq!(
            results.take(ticket, &second_id).unwrap().unwrap().result.id,
            "second"
        );
        assert!(!results.begin_query(ticket).unwrap());
    }

    #[test]
    fn concurrent_duplicate_queries_and_token_execution_have_one_winner() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let ticket = dispatch.begin(session, 1).unwrap();
        let results = Arc::new(Results::default());
        let barrier = Arc::new(Barrier::new(8));
        let attempts = (0..8)
            .map(|_| {
                let results = Arc::clone(&results);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    results.begin_query(ticket).unwrap()
                })
            })
            .collect::<Vec<_>>();
        assert_eq!(
            attempts
                .into_iter()
                .map(|attempt| attempt.join().unwrap())
                .filter(|won| *won)
                .count(),
            1
        );
        let entry_id = opaque_entry_id().unwrap();
        assert!(results
            .publish(
                ticket,
                HashMap::from([(entry_id.clone(), cached(ticket, "one"))])
            )
            .unwrap());
        let barrier = Arc::new(Barrier::new(8));
        let attempts = (0..8)
            .map(|_| {
                let results = Arc::clone(&results);
                let barrier = Arc::clone(&barrier);
                let entry_id = entry_id.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    results.take(ticket, &entry_id).unwrap().is_some()
                })
            })
            .collect::<Vec<_>>();
        assert_eq!(
            attempts
                .into_iter()
                .map(|attempt| attempt.join().unwrap())
                .filter(|won| *won)
                .count(),
            1
        );
    }

    #[test]
    fn stale_publication_and_execution_cannot_replace_or_consume_current_results() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let first = dispatch.begin(session, 1).unwrap();
        let results = Results::default();
        assert!(results.begin_query(first).unwrap());
        let second = dispatch.begin(session, 2).unwrap();
        assert!(results.begin_query(second).unwrap());
        let entry_id = opaque_entry_id().unwrap();
        assert!(!results
            .publish(
                first,
                HashMap::from([(entry_id.clone(), cached(first, "old"))])
            )
            .unwrap());
        assert!(dispatch
            .commit(first, || panic!("obsolete publication"))
            .is_none());
        assert!(dispatch
            .commit(second, || results.publish(
                second,
                HashMap::from([(entry_id.clone(), cached(second, "new"))])
            ))
            .unwrap()
            .unwrap());
        assert!(dispatch
            .with_current(session, 1, |_| panic!("obsolete execution"))
            .is_none());
        assert!(results.take(first, &entry_id).unwrap().is_none());
        assert_eq!(
            results.take(second, &entry_id).unwrap().unwrap().result.id,
            "new"
        );
        dispatch.cancel(session, 2);
        assert!(dispatch
            .with_current(session, 2, |_| panic!("cancelled execution"))
            .is_none());
    }

    #[test]
    fn result_expiry_drops_payloads_without_allowing_same_ticket_replay() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let ticket = dispatch.begin(session, 1).unwrap();
        let results = Results::default();
        let entry_id = opaque_entry_id().unwrap();
        assert!(results.begin_query(ticket).unwrap());
        assert!(results
            .publish(
                ticket,
                HashMap::from([(entry_id.clone(), cached(ticket, "one"))])
            )
            .unwrap());
        {
            let mut state = results.0.lock().unwrap();
            let expires_at = state.expires_at.unwrap();
            state.expire_if_needed(expires_at - Duration::from_nanos(1));
            assert_eq!(state.entries.len(), 1);
            state.expire_if_needed(expires_at);
            assert!(state.entries.is_empty());
        }
        assert!(results.take(ticket, &entry_id).unwrap().is_none());
        assert!(!results.begin_query(ticket).unwrap());
    }

    #[tokio::test]
    async fn already_stale_calls_do_not_poll_backend_work() {
        let polled = AtomicBool::new(false);
        let result = await_current(
            || false,
            async {
                polled.store(true, Ordering::SeqCst);
                Ok(json!("private query"))
            },
            REQUEST_TIMEOUT,
        )
        .await;
        assert_eq!(result.unwrap_err(), "搜索请求已过期。");
        assert!(!polled.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn backend_completion_is_rechecked_before_returning_results() {
        let current = AtomicBool::new(true);
        let result = await_current(
            || current.load(Ordering::SeqCst),
            async {
                current.store(false, Ordering::SeqCst);
                Ok(json!("late result"))
            },
            REQUEST_TIMEOUT,
        )
        .await;
        assert_eq!(result.unwrap_err(), "搜索请求已过期。");
    }

    #[tokio::test]
    async fn cancellation_and_timeout_drop_pending_backend_work() {
        let current = AtomicBool::new(true);
        let dropped = Arc::new(AtomicBool::new(false));
        let drop_signal = DropSignal(Arc::clone(&dropped));
        let call = async {
            let _drop_signal = drop_signal;
            std::future::pending::<Result<Value, String>>().await
        };
        let invalidate = async {
            tokio::time::sleep(Duration::from_millis(1)).await;
            current.store(false, Ordering::SeqCst);
        };
        let (result, ()) = tokio::join!(
            await_current(
                || current.load(Ordering::SeqCst),
                call,
                Duration::from_secs(1)
            ),
            invalidate
        );
        assert_eq!(result.unwrap_err(), "搜索请求已过期。");
        assert!(dropped.load(Ordering::SeqCst));

        let dropped = Arc::new(AtomicBool::new(false));
        let drop_signal = DropSignal(Arc::clone(&dropped));
        let call = async {
            let _drop_signal = drop_signal;
            std::future::pending::<Result<Value, String>>().await
        };
        assert_eq!(
            await_current(|| true, call, Duration::from_millis(1))
                .await
                .unwrap_err(),
            "插件搜索超时。"
        );
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn current_backend_successes_and_errors_are_preserved() {
        assert_eq!(
            await_current(
                || true,
                async { Ok(json!([{"id":"one","title":"420"}])) },
                REQUEST_TIMEOUT
            )
            .await
            .unwrap(),
            json!([{"id":"one","title":"420"}])
        );
        assert_eq!(
            await_current(
                || true,
                async { Err("backend stopped".into()) },
                REQUEST_TIMEOUT
            )
            .await
            .unwrap_err(),
            "backend stopped"
        );
    }
}
