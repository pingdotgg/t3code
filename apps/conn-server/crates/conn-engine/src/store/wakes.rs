//! The per-thread wakes a commit raises for the thread streams.

/// One wake per subscribed thread, so a thread stream reads the store only after a commit
/// that appended to its own thread. Entries are weak: one lives while a stream holds it.
#[derive(Default)]
pub(crate) struct ThreadWakes(
    std::sync::Mutex<
        std::collections::HashMap<String, std::sync::Weak<tokio::sync::watch::Sender<u64>>>,
    >,
);

/// A stream's hold on its thread's wake.
pub(crate) struct ThreadWake {
    _sender: std::sync::Arc<tokio::sync::watch::Sender<u64>>,
    pub(crate) rx: tokio::sync::watch::Receiver<u64>,
}

impl ThreadWakes {
    pub(crate) fn subscribe(&self, thread_id: &str) -> ThreadWake {
        let mut wakes = crate::lock(&self.0);
        wakes.retain(|_, wake| wake.strong_count() > 0);
        let sender = match wakes.get(thread_id).and_then(std::sync::Weak::upgrade) {
            Some(sender) => sender,
            None => {
                let sender = std::sync::Arc::new(tokio::sync::watch::Sender::new(0));
                wakes.insert(thread_id.to_owned(), std::sync::Arc::downgrade(&sender));
                sender
            }
        };
        ThreadWake {
            rx: sender.subscribe(),
            _sender: sender,
        }
    }

    #[cfg(test)]
    pub(crate) fn raise_for_test(&self, thread_ids: &[String], high: u64) {
        self.raise(thread_ids, high);
    }

    #[cfg(test)]
    pub(crate) fn len_for_test(&self) -> usize {
        crate::lock(&self.0).len()
    }

    pub(super) fn raise(&self, thread_ids: &[String], high: u64) {
        if thread_ids.is_empty() {
            return;
        }
        let wakes = crate::lock(&self.0);
        for id in thread_ids {
            if let Some(sender) = wakes.get(id).and_then(std::sync::Weak::upgrade) {
                sender.send_replace(high);
            }
        }
    }
}
