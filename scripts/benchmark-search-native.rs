//! Native SDK benchmark used by benchmark-search.ps1. This is never linked into Qtools.
//! The generated crate includes the selected, unchanged product source modules.
use crate::{everything::EverythingSearch, model::Entry};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::c_void,
    mem::{size_of, zeroed},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[repr(C)]
struct ProcessEntry {
    size: u32,
    usage: u32,
    pid: u32,
    heap: usize,
    module: u32,
    threads: u32,
    parent: u32,
    priority: i32,
    flags: u32,
    name: [u16; 260],
}
#[repr(C)]
struct MemoryCounters {
    size: u32,
    faults: u32,
    peak_working_set: usize,
    working_set: usize,
    peak_paged_pool: usize,
    paged_pool: usize,
    peak_nonpaged_pool: usize,
    nonpaged_pool: usize,
    pagefile: usize,
    peak_pagefile: usize,
    private_bytes: usize,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low: u32,
    high: u32,
}
impl FileTime {
    fn seconds(self) -> f64 {
        (((self.high as u64) << 32) | self.low as u64) as f64 / 10_000_000.0
    }
}
type Handle = *mut c_void;
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
    fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
    fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
    fn GetCurrentProcessId() -> u32;
    fn GetCurrentThread() -> Handle;
    fn GetProcessTimes(
        handle: Handle,
        created: *mut FileTime,
        exited: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn GetThreadTimes(
        handle: Handle,
        created: *mut FileTime,
        exited: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn GetProcessHandleCount(handle: Handle, count: *mut u32) -> i32;
    fn K32GetProcessMemoryInfo(handle: Handle, counters: *mut MemoryCounters, size: u32) -> i32;
}
#[link(name = "user32")]
unsafe extern "system" {
    fn GetGuiResources(process: Handle, flags: u32) -> u32;
}

#[derive(Clone, Default)]
struct Counters {
    cpu_seconds: Option<f64>,
    private_bytes: Option<u64>,
    working_set_bytes: Option<u64>,
    threads: u64,
    handles: Option<u64>,
    user_objects: Option<u64>,
    gdi_objects: Option<u64>,
}
impl Counters {
    fn value(&self) -> Value {
        json!({"cpu_seconds":self.cpu_seconds,"private_bytes":self.private_bytes,"working_set_bytes":self.working_set_bytes,"threads":self.threads,"handles":self.handles,"user_objects":self.user_objects,"gdi_objects":self.gdi_objects})
    }
    fn peak(&mut self, other: &Self) {
        fn max_opt<T: Ord + Copy>(a: Option<T>, b: Option<T>) -> Option<T> {
            match (a, b) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            }
        }
        self.private_bytes = max_opt(self.private_bytes, other.private_bytes);
        self.working_set_bytes = max_opt(self.working_set_bytes, other.working_set_bytes);
        self.handles = max_opt(self.handles, other.handles);
        self.user_objects = max_opt(self.user_objects, other.user_objects);
        self.gdi_objects = max_opt(self.gdi_objects, other.gdi_objects);
        self.threads = self.threads.max(other.threads);
    }
}
fn snapshot() -> BTreeMap<String, Counters> {
    let mut result = BTreeMap::new();
    unsafe {
        let own_pid = GetCurrentProcessId();
        let list = CreateToolhelp32Snapshot(2, 0);
        if list as isize == -1 {
            return result;
        }
        let mut entry: ProcessEntry = zeroed();
        entry.size = size_of::<ProcessEntry>() as u32;
        let mut valid = Process32FirstW(list, &mut entry) != 0;
        while valid {
            let end = entry
                .name
                .iter()
                .position(|c| *c == 0)
                .unwrap_or(entry.name.len());
            let name = String::from_utf16_lossy(&entry.name[..end]);
            if entry.pid == own_pid || name.eq_ignore_ascii_case("everything.exe") {
                let label = if entry.pid == own_pid {
                    "harness".into()
                } else {
                    format!("everything:{}", entry.pid)
                };
                let mut count = Counters {
                    threads: entry.threads as u64,
                    ..Default::default()
                };
                let process = OpenProcess(0x1000, 0, entry.pid);
                if !process.is_null() {
                    let (mut created, mut exited, mut kernel, mut user) = (
                        FileTime::default(),
                        FileTime::default(),
                        FileTime::default(),
                        FileTime::default(),
                    );
                    if GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user)
                        != 0
                    {
                        count.cpu_seconds = Some(kernel.seconds() + user.seconds());
                    }
                    let mut mem: MemoryCounters = zeroed();
                    mem.size = size_of::<MemoryCounters>() as u32;
                    if K32GetProcessMemoryInfo(process, &mut mem, mem.size) != 0 {
                        count.private_bytes = Some(mem.private_bytes as u64);
                        count.working_set_bytes = Some(mem.working_set as u64);
                    }
                    let mut handles = 0;
                    if GetProcessHandleCount(process, &mut handles) != 0 {
                        count.handles = Some(handles as u64);
                    }
                    count.user_objects = Some(GetGuiResources(process, 1) as u64);
                    count.gdi_objects = Some(GetGuiResources(process, 0) as u64);
                    CloseHandle(process);
                }
                result.insert(label, count);
            }
            valid = Process32NextW(list, &mut entry) != 0;
        }
        CloseHandle(list);
    }
    result
}
fn thread_cpu() -> f64 {
    unsafe {
        let (mut a, mut b, mut kernel, mut user) = (
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
        );
        if GetThreadTimes(GetCurrentThread(), &mut a, &mut b, &mut kernel, &mut user) == 0 {
            return 0.0;
        }
        kernel.seconds() + user.seconds()
    }
}
struct Monitor {
    stop: Arc<AtomicBool>,
    worker: thread::JoinHandle<(BTreeMap<String, Counters>, usize, f64)>,
    before: BTreeMap<String, Counters>,
}
impl Monitor {
    fn start() -> Self {
        let before = snapshot();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let worker = thread::spawn(move || {
            let start_cpu = thread_cpu();
            let mut peak = BTreeMap::<String, Counters>::new();
            let mut samples = 0;
            while !flag.load(Ordering::Relaxed) {
                for (key, value) in snapshot() {
                    peak.entry(key).or_default().peak(&value);
                }
                samples += 1;
                thread::sleep(Duration::from_millis(100));
            }
            (peak, samples, thread_cpu() - start_cpu)
        });
        Self {
            stop,
            worker,
            before,
        }
    }
    fn finish(self) -> Value {
        let active_end = snapshot();
        thread::sleep(Duration::from_millis(200));
        let idle_end = snapshot();
        self.stop.store(true, Ordering::Relaxed);
        let (peak, samples, sampler_cpu) = self.worker.join().unwrap();
        let after_sampler_stop = snapshot();
        let mut processes = serde_json::Map::new();
        for (key, end) in after_sampler_stop {
            let before = self.before.get(&key);
            let cpu_delta = before
                .and_then(|b| b.cpu_seconds)
                .zip(end.cpu_seconds)
                .map(|(a, b)| b - a);
            let adjusted_cpu = cpu_delta.map(|value| {
                if key == "harness" {
                    (value - sampler_cpu).max(0.0)
                } else {
                    value
                }
            });
            processes.insert(key.clone(),json!({"idle_before":before.map(Counters::value),"sampled_peak":peak.get(&key).map(Counters::value),"active_end":active_end.get(&key).map(Counters::value),"idle_end":idle_end.get(&key).map(Counters::value),"after_sampler_stop":end.value(),"cpu_delta_seconds":cpu_delta,"cpu_without_sampler_seconds":adjusted_cpu}));
        }
        json!({"processes":processes,"sample_period_ms":100,"sample_count":samples,"sampler_thread_count":1,"sampler_cpu_seconds":sampler_cpu,"idle_end_delay_ms":200,"limits":"Sampled peaks may miss shorter allocations. Harness includes one sampler thread during active_end/idle_end; idle_before/after_sampler_stop do not. Everything CPU includes unrelated background activity; missing OS counters are null. CPU without sampler subtracts the measured sampler thread CPU only, not main-thread snapshot cost."})
    }
}

fn fingerprint(entries: &[Entry]) -> String {
    // Hash only the ordered execution identity, not incidental presentation data.
    let rows: Vec<_> = entries
        .iter()
        .map(|e| (&e.id, &e.target, &e.kind))
        .collect();
    format!("{:x}", Sha256::digest(serde_json::to_vec(&rows).unwrap()))
}
fn stats(samples: &[f64]) -> Value {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let p = |q: f64| {
        sorted[((q * sorted.len() as f64).ceil() as usize)
            .saturating_sub(1)
            .min(sorted.len() - 1)]
    };
    json!({"n":samples.len(),"first_ms":samples[0],"min_ms":sorted[0],"p50_ms":p(0.50),"p95_ms":p(0.95),"p99_ms":p(0.99),"max_ms":sorted[sorted.len()-1]})
}
fn default_queries() -> Vec<String> {
    [
        "hosts",
        "qtools",
        "a",
        "project report",
        "项目 报告",
        "qtools_no_result_9f06d870f975",
        "ext:txt hosts",
        r"C:\Windows\System32\drivers\etc\hosts",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}
fn run_one(
    engine: &mut EverythingSearch,
    resource: &Path,
    query: &str,
) -> (Vec<Entry>, crate::model::FileSearchStatus) {
    #[cfg(optimized_search)]
    {
        engine.with_session(Some(resource), |session| {
            session
                .search_cancellable(query, &|| true)
                .expect("current query unexpectedly cancelled")
        })
    }
    #[cfg(not(optimized_search))]
    {
        engine.search(query, Some(resource))
    }
}
fn single(resource: &Path, repeats: usize) -> Value {
    let mut engine = EverythingSearch::new();
    let monitor = Monitor::start();
    let started = Instant::now();
    let mut cases = Vec::new();
    for query in default_queries() {
        let mut times = Vec::new();
        let mut hashes = Vec::new();
        let mut counts = Vec::new();
        let mut statuses = Vec::new();
        for _ in 0..repeats {
            let t = Instant::now();
            let (entries, status) = run_one(&mut engine, resource, &query);
            times.push(t.elapsed().as_secs_f64() * 1000.0);
            hashes.push(fingerprint(&entries));
            counts.push(entries.len());
            statuses.push(status.state);
        }
        cases.push(json!({"query":query,"timing":stats(&times),"samples_ms":times,"ordered_identity_sha256":hashes,"counts":counts,"statuses":statuses}));
    }
    let elapsed = started.elapsed().as_secs_f64() * 1000.0;
    drop(engine);
    json!({"mode":"single","elapsed_ms":elapsed,"cases":cases,"resources":monitor.finish()})
}

#[derive(Clone)]
struct Completion {
    index: usize,
    finished_ms: f64,
    hash: String,
    count: usize,
    state: String,
}
fn burst(resource: &Path, inputs: usize, interval_ms: u64) -> Value {
    let queries: Vec<_> = (0..inputs)
        .map(|i| {
            if i + 1 == inputs {
                "hosts".into()
            } else {
                format!("qtools_no_result_{i}_9f06d870f975")
            }
        })
        .collect();
    let monitor = Monitor::start();
    let started = Instant::now();
    let resource = resource.to_path_buf();
    let completed = Arc::new(Mutex::new(Vec::<Completion>::new()));
    let jobs_started = Arc::new(Mutex::new(0usize));
    #[cfg(not(optimized_search))]
    {
        let (send, receive) = mpsc::channel::<(usize, String)>();
        let output = completed.clone();
        let started_count = jobs_started.clone();
        let worker = thread::spawn(move || {
            let mut engine = EverythingSearch::new();
            for (index, query) in receive {
                *started_count.lock().unwrap() += 1;
                let (entries, state) = engine.search(&query, Some(&resource));
                output.lock().unwrap().push(Completion {
                    index,
                    finished_ms: started.elapsed().as_secs_f64() * 1000.0,
                    hash: fingerprint(&entries),
                    count: entries.len(),
                    state: state.state,
                });
            }
        });
        for (index, query) in queries.iter().enumerate() {
            wait_until(started, Duration::from_millis(index as u64 * interval_ms));
            send.send((index, query.clone())).unwrap();
        }
        drop(send);
        worker.join().unwrap();
    }
    #[cfg(optimized_search)]
    {
        use crate::search_dispatch::SearchDispatch;
        let dispatch = Arc::new(SearchDispatch::<(usize, String)>::default());
        let session_id = dispatch.start_session();
        let mut workers = Vec::new();
        for (index, query) in queries.iter().enumerate() {
            wait_until(started, Duration::from_millis(index as u64 * interval_ms));
            if let Some(ticket) = dispatch.begin(session_id, index as u64 + 1) {
                if dispatch.enqueue(ticket, (index, query.clone())) {
                    let dispatch = dispatch.clone();
                    let output = completed.clone();
                    let started_count = jobs_started.clone();
                    let resource = resource.clone();
                    workers.push(thread::spawn(move || {
                        let mut engine = EverythingSearch::new();
                        loop {
                            engine.with_session(Some(&resource), |session| {
                                while let Some((ticket, (index, query))) = dispatch.take_next() {
                                    *started_count.lock().unwrap() += 1;
                                    if let Some((entries, state)) = session
                                        .search_cancellable(&query, &|| dispatch.is_current(ticket))
                                    {
                                        let completion = Completion {
                                            index,
                                            finished_ms: started.elapsed().as_secs_f64() * 1000.0,
                                            hash: fingerprint(&entries),
                                            count: entries.len(),
                                            state: state.state,
                                        };
                                        dispatch.commit(ticket, || {
                                            output.lock().unwrap().push(completion)
                                        });
                                    }
                                }
                            });
                            if !dispatch.finish_or_continue() {
                                break;
                            }
                        }
                    }));
                }
            }
        }
        for worker in workers {
            worker.join().unwrap();
        }
    }
    let events:Vec<_>=completed.lock().unwrap().iter().map(|v|json!({"index":v.index,"finished_ms":v.finished_ms,"ordered_identity_sha256":v.hash,"count":v.count,"state":v.state})).collect();
    let final_result = completed
        .lock()
        .unwrap()
        .iter()
        .find(|v| v.index + 1 == inputs)
        .cloned()
        .expect("latest query did not complete");
    json!({"mode":"burst","inputs":inputs,"interval_ms":interval_ms,"jobs_started":*jobs_started.lock().unwrap(),"jobs_completed":events.len(),"events":events,"latest_latency_ms":final_result.finished_ms-(inputs-1)as f64*interval_ms as f64,"latest_ordered_identity_sha256":final_result.hash,"latest_count":final_result.count,"latest_status":final_result.state,"elapsed_ms":started.elapsed().as_secs_f64()*1000.0,"resources":monitor.finish()})
}
fn wait_until(started: Instant, offset: Duration) {
    if let Some(delay) = offset.checked_sub(started.elapsed()) {
        thread::sleep(delay);
    }
}

pub fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let mode = args.first().map(String::as_str).unwrap_or("smoke");
    let resource = std::env::var_os("QTOOLS_BENCH_SDK_DIR")
        .map(std::path::PathBuf::from)
        .expect("QTOOLS_BENCH_SDK_DIR is required");
    let result = match mode {
        "single" => single(
            &resource,
            args.get(1)
                .and_then(|s| s.parse().ok())
                .unwrap_or(15)
                .max(1),
        ),
        "burst" => burst(
            &resource,
            args.get(1)
                .and_then(|s| s.parse().ok())
                .unwrap_or(13)
                .max(2),
            args.get(2).and_then(|s| s.parse().ok()).unwrap_or(120),
        ),
        "smoke" => {
            let monitor = Monitor::start();
            thread::sleep(Duration::from_millis(30));
            json!({"mode":"smoke","empty_fingerprint":fingerprint(&[]),"resources":monitor.finish()})
        }
        _ => panic!("expected single, burst, or smoke"),
    };
    println!(
        "{}",
        json!({"schema":1,"optimized":cfg!(optimized_search),"scope":"Native unchanged product SDK implementation; includes Everything SDK IPC, excludes frontend, Tauri IPC and app search. Result identities are hashed; result paths are not reported, while fixed public test queries may contain paths. Optimized burst uses product SearchDispatch. Baseline burst models serialized FIFO SDK work; it does not reproduce the old Tauri worker pool or guarantee its mutex acquisition order.","result":result})
    );
}
