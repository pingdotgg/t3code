use serde::Serialize;
use std::collections::BTreeMap;
use std::{fs, path::Path};

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct CpuCounters {
    idle: u64,
    total: u64,
    count: u32,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct CpuLimit {
    quota: Option<f64>,
    usage: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct LinuxCpu {
    #[serde(flatten)]
    counters: CpuCounters,
    #[serde(flatten)]
    limit: CpuLimit,
    ancestors: BTreeMap<String, CpuLimit>,
}

fn cpu_ranges(list: &str) -> Option<Vec<(u32, u32)>> {
    list.split(',')
        .map(|range| {
            let range = range.trim();
            let (start, end) = range.split_once('-').unwrap_or((range, range));
            let (start, end) = (start.parse().ok()?, end.parse().ok()?);
            (start <= end).then_some((start, end))
        })
        .collect()
}

fn cpu_counters(stat: &str, affinity: &[(u32, u32)]) -> Option<CpuCounters> {
    let mut result = CpuCounters::default();
    for line in stat.lines() {
        let mut fields = line.split_ascii_whitespace();
        let Some(id) = fields
            .next()
            .and_then(|label| label.strip_prefix("cpu"))
            .and_then(|id| id.parse().ok())
        else {
            continue;
        };
        if !affinity
            .iter()
            .any(|&(first, last)| (first..=last).contains(&id))
        {
            continue;
        }
        let mut times = [0_u64; 8];
        for (slot, field) in times.iter_mut().zip(fields) {
            *slot = field.parse().ok()?;
        }
        // The guest counters are already included in user/nice.
        result.total += times.iter().sum::<u64>();
        result.idle += times[3] + times[4];
        result.count += 1;
    }
    (result.count > 0).then_some(result)
}

fn cpu_quota(max: &str) -> Option<f64> {
    let mut fields = max.split_ascii_whitespace();
    let quota: u64 = fields.next()?.parse().ok()?;
    let period: u64 = fields.next()?.parse().ok()?;
    (period > 0).then_some(quota as f64 / period as f64)
}

fn cpu_usage(stat: &str) -> Option<u64> {
    stat.lines()
        .find_map(|line| line.strip_prefix("usage_usec ")?.parse().ok())
}

fn cpu_limit(path: &Path) -> CpuLimit {
    let quota = fs::read_to_string(path.join("cpu.max"))
        .ok()
        .and_then(|max| cpu_quota(&max));
    let usage = quota.and_then(|_| {
        let stat = fs::read_to_string(path.join("cpu.stat")).ok()?;
        cpu_usage(&stat)
    });
    CpuLimit { quota, usage }
}

impl LinuxCpu {
    pub fn read(server_pid: Option<u32>, include_ancestors: bool) -> Option<Self> {
        use crate::host_resources::{CGROUP_ROOT, process_cgroup};

        let process = server_pid.map_or_else(|| "self".into(), |pid| pid.to_string());
        let status = fs::read_to_string(format!("/proc/{process}/status")).ok()?;
        let affinity = cpu_ranges(
            status
                .lines()
                .find_map(|line| line.strip_prefix("Cpus_allowed_list:"))?,
        )?;
        let counters = cpu_counters(&fs::read_to_string("/proc/stat").ok()?, &affinity)?;
        let cgroup = process_cgroup(server_pid);
        let root = Path::new(CGROUP_ROOT);
        let limit = cgroup
            .as_ref()
            .map(|path| cpu_limit(&root.join(path)))
            .unwrap_or_default();
        let mut ancestors = BTreeMap::new();
        if include_ancestors && let Some(path) = cgroup {
            for parent in path.ancestors().skip(1) {
                let path = if parent.as_os_str().is_empty() {
                    root.to_path_buf()
                } else {
                    root.join(parent)
                };
                let limit = cpu_limit(&path);
                if limit.quota.is_some() {
                    ancestors.insert(path.to_string_lossy().into_owned(), limit);
                }
            }
        }
        Some(Self {
            counters,
            limit,
            ancestors,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sums_only_online_cpus_in_the_affinity_mask() {
        let stat = "cpu 0 0 0 0\ncpu0 10 5 5 100 20 2 3 4 50 0\ncpu1 90 90 90 90\ncpu8 20 0 2 123 0 1 4 5 0 0\n";
        assert_eq!(
            cpu_counters(stat, &cpu_ranges("0,7-9").unwrap()),
            Some(CpuCounters {
                idle: 243,
                total: 304,
                count: 2
            }),
        );
        assert!(cpu_counters(stat, &[(10, 11)]).is_none());
        assert!(cpu_ranges("8-4").is_none());
    }

    #[test]
    fn reads_cgroup_cpu_limit_and_usage() {
        assert_eq!(cpu_quota("150000 100000\n"), Some(1.5));
        assert_eq!(cpu_quota("max 100000\n"), None);
        assert_eq!(cpu_quota("150000 0\n"), None);
        assert_eq!(cpu_usage("user_usec 30\nusage_usec 40\n"), Some(40));
    }

    #[test]
    fn reads_live_process_cpu_counters() {
        let cpu = LinuxCpu::read(Some(std::process::id()), true).unwrap();
        assert!(cpu.counters.count > 0);
        assert!(cpu.counters.total > 0);
    }
}
