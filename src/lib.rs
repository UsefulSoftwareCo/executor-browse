//! The shared Executor Browse daemon. Desktop process management stays in the sq binary.
pub mod agents;
pub mod blocks;
pub mod bundles;
pub mod crypto;
pub mod daemon;
pub mod items;
pub mod local_sites;
pub mod p2p;
pub mod protocol;
pub mod site_databases;
pub mod sync;
pub mod transfer;

#[cfg(not(target_os = "ios"))]
pub mod browser;
#[cfg(all(unix, not(target_os = "ios")))]
mod leftover;
#[cfg(not(target_os = "ios"))]
pub mod mcp;
#[cfg(not(target_os = "ios"))]
pub mod tools;

#[cfg(any(target_os = "ios", test))]
mod ios;
