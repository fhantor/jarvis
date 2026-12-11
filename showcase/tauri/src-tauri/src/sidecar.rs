// The Node sidecar (the agent): finding Node, starting it and reading its messages.

use super::*;
use std::io::{BufRead, BufReader};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};

fn find_node() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("JARVIS_NODE") {
        return Some(PathBuf::from(p));
    }
    // The Node.js shipped inside the app (bundle.externalBin), so users don't need Node installed. Named jarvis-node:
    // a .deb installs it as /usr/bin/jarvis-node, and /usr/bin/node belongs to the nodejs package (#67).
    if let Some(p) = helper_binary("jarvis-node") {
        return Some(p);
    }
    // GUI apps don't get the shell's PATH on macOS, so check the usual installs too.
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "C:\\Program Files\\nodejs"] {
        dirs.push(PathBuf::from(d));
    }
    dirs.into_iter().map(|d| d.join(exe)).find(|p| p.is_file())
}

fn sidecar_script(app: &AppHandle) -> Option<PathBuf> {
    let bundled = app.path().resource_dir().map(|d| d.join("sidecar").join("sidekick.mjs"));
    match bundled {
        Ok(p) if p.is_file() => Some(p),
        #[cfg(debug_assertions)]
        _ => Some(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../sidecar/sidekick.mjs"))),
        #[cfg(not(debug_assertions))]
        _ => None,
    }
}

// Set once the app is quitting: the sidecar then exits on purpose and must not be restarted.
pub(crate) static QUITTING: AtomicBool = AtomicBool::new(false);
// Bumped per spawn, so a process replaced by a manual restart doesn't trigger an automatic one.
static GENERATION: AtomicUsize = AtomicUsize::new(0);
static CRASHES: Mutex<Vec<Instant>> = Mutex::new(Vec::new());
static RESTARTING: AtomicBool = AtomicBool::new(false);
const BACKOFF_SECS: [u64; 3] = [1, 3, 10];
const BRIDGE_PORT: u16 = 17373;

fn wait_for_exit(pid: u32, wait_ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    while Instant::now() < deadline {
        if !process_alive(pid) {
            return true;
        }
        thread::sleep(Duration::from_millis(50));
    }
    !process_alive(pid)
}

fn wait_for_port_release(wait_ms: u64) -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, BRIDGE_PORT));
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(50)).is_err() {
            return true;
        }
        thread::sleep(Duration::from_millis(25));
    }
    false
}

fn clear_generation(current: Option<usize>, exiting: usize) -> bool {
    current == Some(exiting)
}

/// Bounded stop for one pid: most of `timeout_ms` is given to a graceful exit (the caller has already closed the
/// sidecar's stdin so it flushes and leaves), then the process tree is force-terminated and the remaining budget is
/// spent waiting for the pid to disappear. Returns true when the pid is gone. Used by the transactional stop below
/// and by the unit test, so the exact bounded sequence is the one the app runs.
fn stop_pid(pid: u32, timeout_ms: u64) -> bool {
    if !process_alive(pid) {
        return true;
    }
    let started = Instant::now();
    let remaining = || timeout_ms.saturating_sub(started.elapsed().as_millis() as u64);
    // Keep a slice of the budget for the force-kill and its wait, so the whole stop stays inside timeout_ms.
    if wait_for_exit(pid, remaining().saturating_sub(500).max(50)) {
        return true;
    }
    force_terminate(pid);
    wait_for_exit(pid, remaining().max(50))
}

/// The one transactional stop: stdin is dropped so `sidekick.mjs` sees EOF, flushes and exits; if it outlives the
/// budget its process tree is force-terminated; finally the bridge port is waited on (bounded) so the next sidecar
/// cannot race the old one. Idempotent (the handle is taken out of the slot, so a second call is a no-op) and
/// generation-safe: GENERATION is bumped first, so a stale stdout reader thread can never clear a newer handle.
pub(crate) fn stop_sidecar_transactional(app: &AppHandle, timeout_ms: u64) {
    let started = Instant::now();
    let remaining = || timeout_ms.saturating_sub(started.elapsed().as_millis() as u64);
    GENERATION.fetch_add(1, Ordering::SeqCst);
    let old = app.state::<Sidecar>().0.lock().unwrap().take();
    let Some(SidecarHandle { stdin, pid, .. }) = old else {
        return;
    };
    drop(stdin); // EOF: the sidecar flushes state and closes the bridge itself.
    let _ = stop_pid(pid, remaining().saturating_sub(200)); // leave a little budget for the port check
    let _ = wait_for_port_release(remaining().min(600));
}

pub(crate) fn restart_sidecar(app: &AppHandle) {
    if RESTARTING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        stop_sidecar_transactional(&app, 2000);
        if QUITTING.load(Ordering::SeqCst) {
            RESTARTING.store(false, Ordering::SeqCst);
            return;
        }
        let app2 = app.clone();
        if app.run_on_main_thread(move || {
            spawn_sidecar(&app2);
            RESTARTING.store(false, Ordering::SeqCst);
        }).is_err() {
            RESTARTING.store(false, Ordering::SeqCst);
        }
    });
}

pub(crate) fn spawn_sidecar(app: &AppHandle) {
    // Transactional start: never spawn a new jarvis-node.exe while an old one can still be alive. A manual spawn
    // while a handle exists stops it within 2000 ms instead of leaving two sidecars to race for the bridge port.
    if app.state::<Sidecar>().0.lock().unwrap().is_some() {
        stop_sidecar_transactional(app, 2000);
    }
    let Some(node) = find_node() else {
        fallback_menu(app, "Jarvis is missing a part; reinstall it");
        return;
    };
    let Some(script) = sidecar_script(app) else {
        fallback_menu(app, "Jarvis is missing a part; reinstall it");
        return;
    };
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let stderr = log_stdio("sidekick.log");
    let mut cmd = Command::new(node);
    hide_console(&mut cmd);
    cmd.arg(&script)
        .env("JARVIS_VERSION", app.package_info().version.to_string())
        .env("JARVIS_HANDS", helper_binary("jarvis-hands").map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr);
    // Linux: "x11" or "wayland", for what the sidecar offers and how it words things (platform.mjs).
    // Windows: which program owns the tray icon, so the sidecar can show it next to the clock (wintray.mjs).
    #[cfg(windows)]
    cmd.env("JARVIS_EXE", std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default());
    #[cfg(target_os = "linux")]
    cmd.env("JARVIS_SESSION", crate::linux::session().name()).env("JARVIS_LAUNCH", crate::linux::launch_command());
    if let Some(dir) = script.parent() {
        cmd.current_dir(dir);
    }
    own_group(&mut cmd);
    // A leftover sidecar from a previous app run may still be releasing the bridge port. Wait a bounded moment for it
    // (the extension bridge also retries and reports PORT_OCCUPIED, so continue rather than fail the launch).
    if !wait_for_port_release(2000) {
        eprintln!("[sidecar] bridge port {BRIDGE_PORT} is still busy after the stop; starting anyway (the bridge reports it)");
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            fallback_menu(app, &format!("Jarvis failed to start: {e}"));
            return;
        }
    };
    #[cfg(windows)]
    windows_job::assign(&child);
    let pid = child.id();
    let Some(stdin) = child.stdin.take() else {
        force_terminate(pid);
        fallback_menu(app, "Jarvis failed to open the sidecar input channel");
        return;
    };
    *app.state::<Sidecar>().0.lock().unwrap() = Some(SidecarHandle { stdin, pid, generation });
    let stdout = child.stdout.take().expect("piped stdout");
    let app = app.clone();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if GENERATION.load(Ordering::SeqCst) != generation {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            let app2 = app.clone();
            let _ = app.run_on_main_thread(move || handle_sidecar(&app2, msg));
        }
        end_orphans(pid, child.wait().ok());
        {
            let state = app.state::<Sidecar>();
            let mut slot = state.0.lock().unwrap();
            if clear_generation(slot.as_ref().map(|h| h.generation), generation) {
                *slot = None;
            }
        }
        if QUITTING.load(Ordering::SeqCst) || GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let attempt = {
            let mut crashes = CRASHES.lock().unwrap();
            crashes.retain(|t| t.elapsed() < Duration::from_secs(300));
            crashes.push(Instant::now());
            crashes.len()
        };
        let app2 = app.clone();
        if attempt > BACKOFF_SECS.len() {
            let _ = app.run_on_main_thread(move || fallback_menu(&app2, "Jarvis stopped"));
            return;
        }
        thread::sleep(Duration::from_secs(BACKOFF_SECS[attempt - 1]));
        if QUITTING.load(Ordering::SeqCst) || GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let _ = app.run_on_main_thread(move || spawn_sidecar(&app2));
    });
}

// macOS: the sidecar leads its own process group, so if it's killed outright (force quit, out of memory) the Claude
// Code it started goes too; on any normal exit Node ends it itself. Not Linux: apps opened there with xdg-open or gio
// can land in the group, and must outlive a sidecar crash.
#[cfg(target_os = "macos")]
fn own_group(cmd: &mut Command) {
    std::os::unix::process::CommandExt::process_group(cmd, 0);
}
#[cfg(not(target_os = "macos"))]
fn own_group(_: &mut Command) {}

fn end_orphans(pid: u32, status: Option<std::process::ExitStatus>) {
    #[cfg(target_os = "macos")]
    if status.and_then(|s| std::os::unix::process::ExitStatusExt::signal(&s)).is_some() {
        let _ = Command::new("/bin/kill").args(["-TERM", "--", &format!("-{pid}")]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (pid, status);
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    windows_job::process_alive(pid)
}

#[cfg(not(windows))]
fn process_alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn force_terminate(pid: u32) {
    let mut cmd = Command::new("taskkill");
    hide_console(&mut cmd);
    let _ = cmd
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(windows))]
fn force_terminate(pid: u32) {
    let target = if cfg!(target_os = "macos") { format!("-{pid}") } else { pid.to_string() };
    let _ = Command::new("kill")
        .args(["-TERM", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(windows)]
mod windows_job {
    use super::Child;
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;

    type Handle = *mut c_void;
    type Bool = i32;
    type Dword = u32;
    type SizeT = usize;
    type UlongPtr = usize;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: Dword,
        minimum_working_set_size: SizeT,
        maximum_working_set_size: SizeT,
        active_process_limit: Dword,
        affinity: UlongPtr,
        priority_class: Dword,
        scheduling_class: Dword,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimitInformation {
        basic_limit_information: BasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: SizeT,
        job_memory_limit: SizeT,
        peak_process_memory_used: SizeT,
        peak_job_memory_used: SizeT,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: Dword) -> Bool;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> Bool;
        fn OpenProcess(access: Dword, inherit: Bool, pid: Dword) -> Handle;
        fn GetExitCodeProcess(process: Handle, code: *mut Dword) -> Bool;
        fn CloseHandle(handle: Handle) -> Bool;
    }

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x0000_2000;
    const PROCESS_QUERY_LIMITED_INFORMATION: Dword = 0x1000;
    const STILL_ACTIVE: Dword = 259;
    static JOB: OnceLock<isize> = OnceLock::new();

    fn job_handle() -> Option<Handle> {
        let raw = *JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return 0;
            }
            let mut info = ExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                &info as *const _ as *const c_void,
                std::mem::size_of::<ExtendedLimitInformation>() as Dword,
            );
            if ok == 0 {
                CloseHandle(job);
                0
            } else {
                job as isize
            }
        });
        (raw != 0).then_some(raw as Handle)
    }

    pub(super) fn assign(child: &Child) {
        let Some(job) = job_handle() else {
            eprintln!("could not create the Jarvis sidecar job object");
            return;
        };
        let process = child.as_raw_handle() as Handle;
        if unsafe { AssignProcessToJobObject(job, process) } == 0 {
            eprintln!("could not assign the Jarvis sidecar to its job object");
        }
    }

    pub(super) fn process_alive(pid: u32) -> bool {
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return false;
            }
            let mut code = 0;
            let ok = GetExitCodeProcess(process, &mut code);
            CloseHandle(process);
            ok != 0 && code == STILL_ACTIVE
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    // A stand-in sidecar starts a long child (like Claude Code), then is killed outright: the child must not outlive it.
    #[test]
    fn a_sidecar_killed_outright_takes_its_children_with_it() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 60 & echo $!; kill -KILL $$"]).stdout(Stdio::piped());
        own_group(&mut cmd);
        let mut child = cmd.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let orphan: u32 = line.trim().parse().unwrap();
        end_orphans(child.id(), child.wait().ok());
        let alive = || Command::new("/bin/kill").args(["-0", &orphan.to_string()]).stderr(Stdio::null()).status().unwrap().success();
        let end = Instant::now() + Duration::from_secs(3);
        while alive() && Instant::now() < end {
            thread::sleep(Duration::from_millis(50));
        }
        assert!(!alive(), "the sidecar's child was left running");
    }

    #[test]
    fn a_normal_exit_leaves_the_group_alone() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 60 & echo $!"]).stdout(Stdio::piped());
        own_group(&mut cmd);
        let mut child = cmd.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let kid = line.trim().to_string();
        end_orphans(child.id(), child.wait().ok());
        let alive = Command::new("/bin/kill").args(["-0", &kid]).status().unwrap().success();
        let _ = Command::new("/bin/kill").args(["-KILL", &kid]).status();
        assert!(alive, "only a sidecar killed by a signal has its group ended");
    }

}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    // A dummy stand-in for the sidecar (a child that ignores stdin) is stopped by the same bounded primitive the app
    // uses: it is force-terminated within the timeout, the pid is really gone (no orphan), and stopping again is a
    // fast no-op. Portable: `ping` on Windows, `sleep` elsewhere; no admin rights and no network traffic.
    #[test]
    fn stop_pid_terminates_a_dummy_child_within_the_budget() {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            hide_console(&mut c);
            c.args(["/C", "ping", "-n", "60", "127.0.0.1"]);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sh");
            // `exec` keeps the dummy to one pid, so the test can never leave a seconds-long `sleep` behind.
            c.args(["-c", "exec sleep 60"]);
            c
        };
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        let mut child = cmd.spawn().expect("spawn the dummy child");
        let pid = child.id();
        let started = Instant::now();
        assert!(stop_pid(pid, 1500), "the dummy child was not gone within the bounded stop");
        assert!(started.elapsed() < Duration::from_millis(2500), "the bounded stop overran its budget");
        let _ = child.wait(); // reap our own handle, no zombie left for this process tree
        assert!(!process_alive(pid), "the dummy child was left running after the stop");
        assert!(stop_pid(pid, 100), "a repeated stop is a no-op once the pid is gone");
    }
}

#[cfg(test)]
mod generation_tests {
    use super::clear_generation;

    #[test]
    fn older_generation_cleanup_never_clears_a_newer_handle() {
        assert!(clear_generation(Some(7), 7));
        assert!(!clear_generation(Some(8), 7));
        assert!(!clear_generation(None, 7));
    }
}
