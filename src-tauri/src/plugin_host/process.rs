use super::*;
use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
fn validate_args(args: &Value) -> Result<Vec<String>> {
    let args = args
        .as_array()
        .filter(|args| args.len() <= 128)
        .ok_or_else(|| PluginError::invalid("启动参数必须是字符串数组，最多128项。"))?;
    let mut total = 0;
    args.iter()
        .map(|arg| {
            let arg = arg
                .as_str()
                .filter(|arg| !arg.contains('\0'))
                .ok_or_else(|| PluginError::invalid("启动参数无效。"))?;
            total += arg.len();
            if total > 24000 {
                return Err(PluginError::new("E_TOO_LARGE", "启动参数超过限制。"));
            }
            Ok(arg.into())
        })
        .collect()
}
impl PluginHost {
    pub(super) fn execute(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let executable = string(params, "executable")?;
        let args = validate_args(params.get("args").unwrap_or(&json!([])))?;
        let cwd = params.get("cwd").and_then(Value::as_str);
        let input = params
            .get("input")
            .and_then(Value::as_str)
            .unwrap_or("")
            .as_bytes()
            .to_vec();
        if input.len() > CHUNK_BYTES {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "程序标准输入不能超过64 KB。",
            ));
        }
        let mut checked = super::files::trusted_path(&self.core, executable)?;
        if let Some(expected) = params.get("sha256").and_then(Value::as_str) {
            let hash = super::files::hash_file(checked.file.as_mut().unwrap())?;
            if expected != hash {
                return Err(PluginError::new(
                    "E_CONFLICT",
                    "程序内容与请求中指定的哈希不一致。",
                ));
            }
        }
        let auth = self.authorize(identity, "process.execute", params)?;
        auth.check()?;
        let timeout = params
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(30_000);
        if !(100..=120_000).contains(&timeout) {
            return Err(PluginError::invalid("进程超时必须为100至120000毫秒。"));
        }
        let task = self.begin_task(identity, "process.execute", params)?;
        let mut command = Command::new(&checked.path);
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let cwd_guard = if let Some(cwd) = cwd {
            let checked = super::files::trusted_path(&self.core, cwd)?;
            command.current_dir(&checked.path);
            Some(checked)
        } else {
            None
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000 | 0x4);
        }
        // No shell interpolation. Native code still has the complete current user's authority.
        let mut child = command
            .spawn()
            .map_err(|_| PluginError::new("E_PROCESS", "无法启动本地程序。"))?;
        #[cfg(windows)]
        let job = match Job::attach_and_resume(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let mut stdin = child.stdin.take().unwrap();
        let input_writer = thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let overflow = Arc::new(AtomicBool::new(false));
        let out_overflow = overflow.clone();
        let err_overflow = overflow.clone();
        let out = thread::spawn(move || bounded_output(stdout, out_overflow));
        let err = thread::spawn(move || bounded_output(stderr, err_overflow));
        let start = Instant::now();
        let mut failure = None;
        let exit;
        loop {
            let check = task.check().and_then(|_| auth.check());
            if let Err(error) = check {
                failure = Some(error);
                let _ = child.kill();
                exit = child.wait().ok();
                break;
            }
            if overflow.load(Ordering::SeqCst) {
                failure = Some(PluginError::new(
                    "E_TOO_LARGE",
                    "进程输出超过64 KB，已停止直接启动的进程。",
                ));
                let _ = child.kill();
                exit = child.wait().ok();
                break;
            }
            if start.elapsed() > Duration::from_millis(timeout) {
                failure = Some(PluginError::new(
                    "E_TIMEOUT",
                    "本地程序执行超时，已停止直接启动的进程。",
                ));
                let _ = child.kill();
                exit = child.wait().ok();
                break;
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit = Some(status);
                    break;
                }
                Ok(None) => thread::sleep(Duration::from_millis(20)),
                Err(_) => {
                    failure = Some(PluginError::new("E_PROCESS", "无法查询本地程序执行状态。"));
                    let _ = child.kill();
                    exit = child.wait().ok();
                    break;
                }
            }
        }
        // Closing the job terminates ordinary descendants and closes inherited pipes.
        // A job is resource cleanup, not a security sandbox for trusted native code.
        #[cfg(windows)]
        drop(job);
        let _ = input_writer.join();
        let stdout = out.join().unwrap_or_default();
        let stderr = err.join().unwrap_or_default();
        drop(cwd_guard);
        drop(checked);
        if let Some(error) = failure {
            return Err(error);
        }
        // A fast process can exit before the pipe-reader thread observes the
        // last bytes. Recheck after joining so truncated output is never a success.
        if overflow.load(Ordering::SeqCst) {
            return Err(PluginError::new("E_TOO_LARGE", "进程输出超过64 KB。"));
        }
        auth.check()?;
        Ok(
            json!({"exitCode":exit.and_then(|status|status.code()),"stdout":String::from_utf8_lossy(&stdout),"stderr":String::from_utf8_lossy(&stderr),"durationMs":start.elapsed().as_millis() as u64,"trustedNative":true,"descendantsMayContinue":false}),
        )
    }
}
#[cfg(windows)]
pub(crate) struct Job(windows::Win32::Foundation::HANDLE);
#[cfg(windows)]
// The handle is owned exclusively by this value and is only moved between
// worker threads while the child process is active.  No shared access is
// exposed; transferring ownership is therefore safe.
unsafe impl Send for Job {}
#[cfg(windows)]
impl Job {
    pub(crate) fn attach_and_resume(child: &std::process::Child) -> Result<Self> {
        use std::os::windows::{io::AsRawHandle, process::ChildExt};
        use windows::{
            core::PCWSTR,
            Win32::{
                Foundation::HANDLE,
                System::{
                    JobObjects::{
                        AssignProcessToJobObject, CreateJobObjectW,
                        JobObjectExtendedLimitInformation, SetInformationJobObject,
                        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    },
                    Threading::ResumeThread,
                },
            },
        };
        unsafe {
            let job = Self(
                CreateJobObjectW(None, PCWSTR::null())
                    .map_err(|_| PluginError::new("E_PROCESS", "无法创建进程资源组。"))?,
            );
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            )
            .map_err(|_| PluginError::new("E_PROCESS", "无法设置进程资源清理规则。"))?;
            AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle()))
                .map_err(|_| PluginError::new("E_PROCESS", "无法将程序加入资源组，已取消执行。"))?;
            if ResumeThread(HANDLE(child.main_thread_handle().as_raw_handle())) == u32::MAX {
                return Err(PluginError::new("E_PROCESS", "无法恢复本地程序执行。"));
            }
            Ok(job)
        }
    }
}
#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}
fn bounded_output(mut reader: impl Read, overflow: Arc<AtomicBool>) -> Vec<u8> {
    let mut result = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                if result.len() + count > CHUNK_BYTES {
                    overflow.store(true, Ordering::SeqCst);
                    break;
                }
                result.extend_from_slice(&buffer[..count]);
            }
        }
    }
    result
}
