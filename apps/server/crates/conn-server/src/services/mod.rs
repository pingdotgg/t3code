//! Application services backed by the embedded `laravel-rust` application (`app.sqlite`) and
//! in-memory brokers.

pub mod annotations;
pub mod clock;
pub mod http_client;
pub mod panels;
pub mod scheduled;
pub mod secrets;
pub mod test_logins;
