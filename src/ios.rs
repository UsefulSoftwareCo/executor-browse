use std::{
    ffi::{CStr, CString, c_char},
    panic::catch_unwind,
    path::Path,
    ptr,
    time::{Duration, Instant},
};

use anyhow::{Result, ensure};
use tokio::{net::TcpListener, runtime::Runtime, sync::oneshot, task::JoinHandle};

use crate::{crypto, daemon, p2p::P2pNode, protocol};

pub struct SqIos {
    runtime: Runtime,
    drain: oneshot::Sender<()>,
    server: JoinHandle<std::io::Result<()>>,
    p2p: P2pNode,
}

impl SqIos {
    fn start(dir: &Path, name: &str) -> Result<(Self, u16, CString)> {
        ensure!(dir.is_absolute(), "An absolute data directory is required");
        ensure!(!name.trim().is_empty(), "A device name is required");
        std::fs::create_dir_all(dir)?;
        // On physical iOS, /var is a symlink to /private/var, which causes
        // SQLite's SQLITE_OPEN_NOFOLLOW to fail with SQLITE_CANTOPEN_SYMLINK.
        let dir = std::fs::canonicalize(dir)?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("sq-ios")
            .enable_all()
            .build()?;
        let token = crypto::random_token("sq_local_");
        let (drain, done) = oneshot::channel();
        let (port, p2p, server) = runtime.block_on(async {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
            let port = listener.local_addr()?.port();
            let state = daemon::open(&dir, name.into(), &token, port, true, false).await?;
            let p2p = state.p2p.clone();
            let app = daemon::secure(protocol::router(state.clone()), state);
            let server = tokio::spawn(async move {
                axum::serve(listener, app)
                    .with_graceful_shutdown(async {
                        let _ = done.await;
                    })
                    .await
            });
            Ok::<_, anyhow::Error>((port, p2p, server))
        })?;
        Ok((
            Self {
                runtime,
                drain,
                server,
                p2p,
            },
            port,
            CString::new(token)?,
        ))
    }

    fn stop(self, budget: Duration) {
        let deadline = Instant::now() + budget;
        let _ = self.drain.send(());
        let SqIos {
            runtime,
            server,
            p2p,
            ..
        } = self;
        runtime.block_on(async move {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let _ = tokio::time::timeout(remaining.min(Duration::from_secs(2)), server).await;
            let remaining = deadline.saturating_duration_since(Instant::now());
            p2p.shutdown_with_timeout(remaining).await;
        });
        let remaining = deadline.saturating_duration_since(Instant::now());
        runtime.shutdown_timeout(remaining);
    }
}

/// # Safety
/// Inputs must be valid NUL-terminated UTF-8. Outputs must be distinct writable pointers.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sq_ios_start(
    data_dir: *const c_char,
    device_name: *const c_char,
    out_port: *mut u16,
    out_token: *mut *mut c_char,
    out_err: *mut *mut c_char,
) -> *mut SqIos {
    if out_port.is_null() || out_token.is_null() || out_err.is_null() {
        return ptr::null_mut();
    }
    unsafe {
        *out_port = 0;
        *out_token = ptr::null_mut();
        *out_err = ptr::null_mut();
    }
    let result = catch_unwind(|| {
        ensure!(
            !data_dir.is_null() && !device_name.is_null(),
            "Missing daemon options"
        );
        let dir = unsafe { CStr::from_ptr(data_dir) }.to_str()?;
        let name = unsafe { CStr::from_ptr(device_name) }.to_str()?;
        SqIos::start(Path::new(dir), name)
    })
    .unwrap_or_else(|_| Err(anyhow::anyhow!("Daemon initialization panicked")));
    match result {
        Ok((handle, port, token)) => {
            unsafe {
                *out_port = port;
                *out_token = token.into_raw();
            }
            Box::into_raw(Box::new(handle))
        }
        Err(err) => {
            let message = format!("{err:#}").replace('\0', " ");
            if let Ok(message) = CString::new(message) {
                unsafe { *out_err = message.into_raw() };
            }
            ptr::null_mut()
        }
    }
}

/// # Safety
/// Pass a live handle returned by sq_ios_start at most once, or NULL.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sq_ios_stop(handle: *mut SqIos) {
    unsafe { sq_ios_stop_with_timeout(handle, 7000) };
}

/// # Safety
/// Pass a live handle returned by sq_ios_start at most once, or NULL.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sq_ios_stop_with_timeout(handle: *mut SqIos, timeout_ms: u64) {
    if !handle.is_null() {
        let _ = catch_unwind(std::panic::AssertUnwindSafe(|| {
            unsafe { Box::from_raw(handle) }.stop(Duration::from_millis(timeout_ms))
        }));
    }
}

/// # Safety
/// `host` must be a valid NUL-terminated UTF-8 string or NULL.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sq_ios_site_key(host: *const c_char) -> *mut c_char {
    if host.is_null() {
        return ptr::null_mut();
    }
    let result = catch_unwind(|| {
        let raw = unsafe { CStr::from_ptr(host) }.to_str().ok()?;
        let key = crate::sync::site_key(raw)?;
        CString::new(key).ok().map(CString::into_raw)
    });
    match result {
        Ok(Some(ptr)) => ptr,
        _ => ptr::null_mut(),
    }
}

/// # Safety
/// Pass a string returned by sq_ios_start or sq_ios_site_key at most once, or NULL.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sq_ios_free_string(value: *mut c_char) {
    if !value.is_null() {
        drop(unsafe { CString::from_raw(value) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn site_key_matches_daemon_psl() {
        unsafe {
            let ptr = sq_ios_site_key(c"https://sub.example.co.uk/path".as_ptr());
            assert!(!ptr.is_null());
            assert_eq!(CStr::from_ptr(ptr).to_str().unwrap(), "example.co.uk");
            sq_ios_free_string(ptr);
            let bare = sq_ios_site_key(c".api.github.com".as_ptr());
            assert!(!bare.is_null());
            assert_eq!(CStr::from_ptr(bare).to_str().unwrap(), "github.com");
            sq_ios_free_string(bare);
            assert!(sq_ios_site_key(ptr::null()).is_null());
        }
    }

    #[test]
    fn invalid_options_clear_outputs() {
        let (mut port, mut token, mut error) = (123, ptr::null_mut(), ptr::null_mut());
        unsafe {
            let handle = sq_ios_start(
                c"relative".as_ptr(),
                c"Phone".as_ptr(),
                &mut port,
                &mut token,
                &mut error,
            );
            assert!(handle.is_null() && token.is_null() && !error.is_null());
            assert_eq!(port, 0);
            sq_ios_free_string(error);
            sq_ios_stop(handle);
            sq_ios_free_string(token);
        }
    }

    #[test]
    fn stop_with_timeout_is_bounded_and_null_safe() -> Result<()> {
        unsafe {
            sq_ios_stop(ptr::null_mut());
            sq_ios_stop_with_timeout(ptr::null_mut(), 50);
        }
        let dir = tempfile::tempdir()?;
        let path = CString::new(dir.path().to_str().unwrap())?;
        let (mut port, mut token, mut error) = (0, ptr::null_mut(), ptr::null_mut());
        let handle = unsafe {
            sq_ios_start(
                path.as_ptr(),
                c"Phone".as_ptr(),
                &mut port,
                &mut token,
                &mut error,
            )
        };
        assert!(!handle.is_null() && error.is_null() && !token.is_null() && port != 0);
        unsafe { sq_ios_free_string(token) };
        let started = Instant::now();
        unsafe { sq_ios_stop_with_timeout(handle, 2000) };
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(2500),
            "bounded stop took {elapsed:?}"
        );
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
        Ok(())
    }

    #[test]
    fn embedded_daemon_authenticates_and_restarts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = CString::new(dir.path().to_str().unwrap())?;
        let client = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let mut previous = String::new();
        let mut node = None;
        for _ in 0..2 {
            let (mut port, mut token, mut error) = (0, ptr::null_mut(), ptr::null_mut());
            let handle = unsafe {
                sq_ios_start(
                    path.as_ptr(),
                    c"Phone".as_ptr(),
                    &mut port,
                    &mut token,
                    &mut error,
                )
            };
            assert!(!handle.is_null() && error.is_null() && !token.is_null());
            let secret = unsafe { CStr::from_ptr(token) }.to_str()?.to_owned();
            unsafe { sq_ios_free_string(token) };
            assert_ne!(port, 0);
            assert_ne!(previous, secret);
            let url = format!("http://127.0.0.1:{port}/v1/status");
            let status = client.block_on(async {
                let http = reqwest::Client::new();
                assert_eq!(
                    http.get(&url).bearer_auth(&previous).send().await?.status(),
                    401
                );
                http.get(&url)
                    .bearer_auth(&secret)
                    .send()
                    .await?
                    .error_for_status()?
                    .json::<serde_json::Value>()
                    .await
            })?;
            assert_eq!(status["deviceName"], "Phone");
            assert_eq!(status["port"], port);
            assert_eq!(status["browsers"], serde_json::json!([]));
            assert_eq!(
                node.get_or_insert(status["nodeId"].clone()),
                &status["nodeId"]
            );
            unsafe { sq_ios_stop(handle) };
            assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
            previous = secret;
        }
        assert!(!dir.path().join("local.token").exists());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn embedded_daemon_opens_through_symlinked_parent_dir() -> Result<()> {
        let base = tempfile::tempdir()?;
        let real = base.path().join("private");
        std::fs::create_dir_all(&real)?;
        let alias = base.path().join("var");
        std::os::unix::fs::symlink(&real, &alias)?;
        let data_dir = alias.join("Application Support/Squishy");
        let path = CString::new(data_dir.to_str().unwrap())?;
        let (mut port, mut token, mut error) = (0, ptr::null_mut(), ptr::null_mut());
        let handle = unsafe {
            sq_ios_start(
                path.as_ptr(),
                c"Phone".as_ptr(),
                &mut port,
                &mut token,
                &mut error,
            )
        };
        assert!(!handle.is_null() && error.is_null() && !token.is_null() && port != 0);
        unsafe {
            sq_ios_free_string(token);
            sq_ios_stop(handle);
        }
        assert!(real.join("Application Support/Squishy/sync.sqlite3").exists());
        Ok(())
    }
}
