//! Hold room for both the pending file and its eventual thread copy. No
//! filesystem query or reservation is needed for ordinary uploads.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
};

const RESERVE: u64 = 1024 * 1024 * 1024;
static IN_FLIGHT: Mutex<BTreeMap<PathBuf, u64>> = Mutex::new(BTreeMap::new());

pub(super) struct Reservation {
    directory: PathBuf,
    bytes: u64,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let mut in_flight = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(total) = in_flight.get_mut(&self.directory) {
            *total -= self.bytes;
            if *total == 0 {
                in_flight.remove(&self.directory);
            }
        }
    }
}

pub(super) fn reserve(directory: &Path, size: u64) -> Option<Reservation> {
    let directory = directory
        .canonicalize()
        .unwrap_or_else(|_| directory.to_owned());
    reserve_with(directory, size, |dir| {
        let disks = sysinfo::Disks::new_with_refreshed_list().ok()?;
        disks
            .iter()
            .filter(|disk| dir.starts_with(disk.mount_point()))
            .max_by_key(|disk| disk.mount_point().components().count())
            .map(|disk| disk.available_space())
    })
}

fn reserve_with(
    directory: PathBuf,
    size: u64,
    sample: impl FnOnce(&Path) -> Option<u64>,
) -> Option<Reservation> {
    let bytes = size.checked_mul(2)?;
    let before = IN_FLIGHT
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&directory)
        .copied()
        .unwrap_or(0);
    // Some filesystems don't report free space. As in the HTTP contract, let
    // the actual write decide in that case. Don't block drops while sampling.
    let available = sample(&directory).unwrap_or(u64::MAX);
    let mut in_flight = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
    let current = in_flight.get(&directory).copied().unwrap_or(0);
    if available
        < RESERVE
            .checked_add(before.max(current))?
            .checked_add(bytes)?
    {
        return None;
    }
    in_flight.insert(directory.clone(), current + bytes);
    Some(Reservation { directory, bytes })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_uploads_reserve_two_copies_and_release_on_drop() {
        let dir = PathBuf::from(uuid::Uuid::new_v4().to_string());
        let size = crate::attachment_store::MAX_DIRECT_FILE_BYTES;
        let room = RESERVE + 2 * size;
        assert!(reserve_with(dir.clone(), size, |_| Some(room - 1)).is_none());
        let first = reserve_with(dir.clone(), size, |_| Some(room)).unwrap();
        assert!(reserve_with(dir.clone(), size, |_| Some(room)).is_none());
        // Completion during the sample must not make the same room available twice.
        assert!(reserve_with(dir.clone(), size, |_| {
            drop(first);
            Some(room)
        })
        .is_none());
        assert!(reserve_with(dir.clone(), size, |_| Some(room)).is_some());
        assert!(reserve_with(dir, size, |_| None).is_some());
    }
}
