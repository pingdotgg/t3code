#[cfg(target_os = "linux")]
mod linux {
    use serde::Serialize;
    use std::fs;
    use std::path::{Component, Path};

    pub const CGROUP_ROOT: &str = "/sys/fs/cgroup";

    #[derive(Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct LinuxHostResources {
        cpu_some_avg60: Option<f64>,
        memory_full_avg60: Option<f64>,
        memory_some_avg10: Option<f64>,
        memory_full_avg10: Option<f64>,
        io_full_avg60: Option<f64>,
        agents_memory_full_avg10: Option<f64>,
        memory_available_bytes: Option<u64>,
        memory_total_bytes: Option<u64>,
        cgroup_memory_available_bytes: Option<u64>,
        cgroup_memory_total_bytes: Option<u64>,
    }

    fn psi_average(text: &str, kind: &str, window: &str) -> Option<f64> {
        let mut fields = text.lines().find_map(|line| {
            let mut fields = line.split_ascii_whitespace();
            (fields.next()? == kind).then_some(fields)
        })?;
        let value: f64 = fields
            .find_map(|field| {
                let (key, value) = field.split_once('=')?;
                (key == window).then_some(value)
            })?
            .parse()
            .ok()?;
        (value.is_finite() && value >= 0.0).then_some(value)
    }

    fn meminfo_bytes(text: &str, key: &str) -> Option<u64> {
        let line = text.lines().find_map(|line| line.strip_prefix(key))?;
        let mut fields = line.split_ascii_whitespace();
        let kib: u64 = fields.next()?.parse().ok()?;
        (fields.next()? == "kB")
            .then(|| kib.checked_mul(1024))
            .flatten()
    }

    fn cgroup_relative_path(path: &str) -> Option<&Path> {
        let relative = Path::new(path.strip_prefix('/')?);
        relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
            .then_some(relative)
    }

    pub fn process_cgroup(server_pid: Option<u32>) -> Option<std::path::PathBuf> {
        let process = server_pid.map_or_else(|| "self".into(), |pid| pid.to_string());
        let cgroup = fs::read_to_string(format!("/proc/{process}/cgroup")).ok()?;
        cgroup
            .lines()
            .find_map(|line| cgroup_relative_path(line.strip_prefix("0::")?))
            .map(Path::to_path_buf)
    }

    fn cgroup_memory(max: &str, current: &str, stat: &str) -> Option<(u64, u64)> {
        let max: u64 = max.trim().parse().ok()?;
        let current: u64 = current.trim().parse().ok()?;
        let inactive_file = stat
            .lines()
            .find_map(|line| line.strip_prefix("inactive_file ")?.parse::<u64>().ok())
            .unwrap_or(0);
        Some((
            max,
            max.saturating_sub(current.saturating_sub(inactive_file)),
        ))
    }

    impl LinuxHostResources {
        pub fn read(server_pid: Option<u32>, agent_slice: Option<&str>) -> Self {
            let read = |path| fs::read_to_string(path).unwrap_or_default();
            let cpu = read("/proc/pressure/cpu");
            let memory = read("/proc/pressure/memory");
            let io = read("/proc/pressure/io");
            let meminfo = read("/proc/meminfo");
            let agents_memory_full_avg10 =
                agent_slice.and_then(cgroup_relative_path).and_then(|path| {
                    let text = fs::read_to_string(
                        Path::new(CGROUP_ROOT).join(path).join("memory.pressure"),
                    )
                    .ok()?;
                    psi_average(&text, "full", "avg10")
                });
            let cgroup_memory = process_cgroup(server_pid).and_then(|path| {
                let path = Path::new(CGROUP_ROOT).join(path);
                let max = fs::read_to_string(path.join("memory.max")).ok()?;
                if max.trim() == "max" {
                    return None;
                }
                cgroup_memory(
                    &max,
                    &fs::read_to_string(path.join("memory.current")).ok()?,
                    &fs::read_to_string(path.join("memory.stat")).unwrap_or_default(),
                )
            });
            Self {
                cpu_some_avg60: psi_average(&cpu, "some", "avg60"),
                memory_full_avg60: psi_average(&memory, "full", "avg60"),
                memory_some_avg10: psi_average(&memory, "some", "avg10"),
                memory_full_avg10: psi_average(&memory, "full", "avg10"),
                io_full_avg60: psi_average(&io, "full", "avg60"),
                agents_memory_full_avg10,
                memory_available_bytes: meminfo_bytes(&meminfo, "MemAvailable:"),
                memory_total_bytes: meminfo_bytes(&meminfo, "MemTotal:"),
                cgroup_memory_available_bytes: cgroup_memory.map(|(_, available)| available),
                cgroup_memory_total_bytes: cgroup_memory.map(|(total, _)| total),
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn reads_psi_averages_by_category_and_window() {
            let psi = "some avg10=18.41 avg60=4.21 avg300=0.11 total=18\nfull avg10=0.24 avg60=0.00 total=4\n";
            assert_eq!(psi_average(psi, "some", "avg60"), Some(4.21));
            assert_eq!(psi_average(psi, "full", "avg10"), Some(0.24));
            assert_eq!(psi_average(psi, "full", "avg60"), Some(0.0));
            assert_eq!(psi_average(psi, "full", "avg300"), None);
            assert_eq!(psi_average("full avg10=inf", "full", "avg10"), None);
        }

        #[test]
        fn reads_available_and_total_memory_in_bytes() {
            let meminfo = "MemTotal: 8192 kB\nMemFree: 128 kB\nMemAvailable: 6000 kB\n";
            assert_eq!(meminfo_bytes(meminfo, "MemTotal:"), Some(8192 * 1024));
            assert_eq!(meminfo_bytes(meminfo, "MemAvailable:"), Some(6000 * 1024));
            assert_eq!(meminfo_bytes("MemAvailable: 6000", "MemAvailable:"), None);
        }

        #[test]
        fn resolves_cgroups_inside_the_v2_mount() {
            assert_eq!(cgroup_relative_path("/"), Some(Path::new("")));
            assert_eq!(
                cgroup_relative_path("/user.slice/agents.slice"),
                Some(Path::new("user.slice/agents.slice"))
            );
            assert_eq!(cgroup_relative_path("/../proc"), None);
            assert_eq!(cgroup_relative_path("//proc"), None);
        }

        #[test]
        fn accounts_for_reclaimable_cache_only_when_memory_is_capped() {
            assert_eq!(
                cgroup_memory("1024\n", "600\n", "anon 450\ninactive_file 100\n"),
                Some((1024, 524))
            );
            assert_eq!(cgroup_memory("1024", "1200", ""), Some((1024, 0)));
            assert_eq!(cgroup_memory("1024", "", ""), None);
            assert_eq!(cgroup_memory("max", "600", ""), None);
        }

        #[test]
        fn reads_the_live_linux_kernel_metrics() {
            let snapshot = LinuxHostResources::read(Some(std::process::id()), None);
            assert!(snapshot.memory_total_bytes.is_some_and(|total| total > 0));
        }
    }
}

#[cfg(target_os = "linux")]
pub use linux::{CGROUP_ROOT, LinuxHostResources, process_cgroup};

#[cfg(target_os = "macos")]
pub fn available_memory_bytes() -> Option<u64> {
    static HOST: std::sync::OnceLock<(libc::mach_port_t, libc::c_long)> =
        std::sync::OnceLock::new();
    #[allow(deprecated)]
    let &(host, page_size) = HOST.get_or_init(|| {
        // SAFETY: these queries take no pointers and the host port lives for the process.
        unsafe { (libc::mach_host_self(), libc::sysconf(libc::_SC_PAGESIZE)) }
    });
    let mut stats = std::mem::MaybeUninit::<libc::vm_statistics64>::zeroed();
    let mut count = libc::HOST_VM_INFO64_COUNT;
    // SAFETY: the Mach call receives a writable buffer of the size supplied in count.
    let result = unsafe {
        libc::host_statistics64(
            host,
            libc::HOST_VM_INFO64,
            stats.as_mut_ptr().cast(),
            &mut count,
        )
    };
    if result != libc::KERN_SUCCESS || count < libc::HOST_VM_INFO64_COUNT || page_size <= 0 {
        return None;
    }
    // SAFETY: the kernel filled the buffer on success.
    let stats = unsafe { stats.assume_init() };
    // Mach free_count already includes speculative pages.
    Some((u64::from(stats.free_count) + u64::from(stats.inactive_count)) * page_size as u64)
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn reads_available_memory_on_macos() {
    assert!(available_memory_bytes().is_some_and(|bytes| bytes > 0));
}
