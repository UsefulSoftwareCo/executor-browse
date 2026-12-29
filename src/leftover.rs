//! A browser that outlived the sq that started it, for example after sq was killed.
//!
//! It still holds the profile's storage. A second browser on the same profile cannot read what
//! sites saved there. So sq notes which process it started, and the next sq ends exactly that one.
//! Everything else that uses the profile is left alone, and sq then does not start a browser.
use std::{
    collections::HashSet, fs, io::Write, os::unix::fs::MetadataExt, path::Path, time::Duration,
};

use anyhow::{Context, Result, ensure};
use rustix::process::{Pid, Signal};
use serde::{Deserialize, Serialize};
use tokio::time::{Instant, sleep};

/// Chromium writes its profile to disk while it closes.
const CLOSE: Duration = Duration::from_secs(10);
const KILL: Duration = Duration::from_secs(5);

/// In the profile folder.
const NOTE: &str = "sq-browser.json";
const PROFILE: &str = "--user-data-dir=";

/// One process. The number alone can go to another program later.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
struct Id {
    pid: u32,
    started: String,
}

#[derive(Serialize, Deserialize)]
struct Note {
    sq: Id,
    browser: Id,
}

#[derive(Clone, Debug)]
struct Process {
    id: Id,
    parent: u32,
    /// The arguments joined by spaces.
    args: String,
    /// Whether it runs on the profile in question. `None` if its folder cannot be found.
    on_profile: Option<bool>,
}

impl Process {
    fn uses(&self) -> bool {
        self.on_profile == Some(true)
    }

    fn is_helper(&self) -> bool {
        self.args.contains(" --type=")
    }
}

/// Notes the browser that this sq just started.
pub(crate) async fn note(profile: &Path, browser: u32) -> Result<()> {
    let me = std::process::id();
    let processes = processes(profile).await?;
    let sq = processes
        .iter()
        .find(|p| p.id.pid == me)
        .context("Could not find sq itself")?;
    // Being our child proves that the number has not gone to another program.
    let browser = processes
        .iter()
        .find(|p| p.id.pid == browser && p.parent == me)
        .context("Chromium did not start")?;
    let note = Note {
        sq: sq.id.clone(),
        browser: browser.id.clone(),
    };
    let mut file = tempfile::NamedTempFile::new_in(profile)?;
    file.write_all(&serde_json::to_vec(&note)?)?;
    file.persist(profile.join(NOTE))?;
    Ok(())
}

#[derive(Debug, Default, PartialEq)]
struct Found {
    /// The browser that sq noted, with its helpers.
    ours: Vec<Id>,
    /// Helpers of a browser that has closed. They end by themselves.
    others: Vec<Id>,
}

/// What still runs on the profile. An error if that is something this sq (`me`) must leave alone.
/// `known` holds what already proved to be ours: a helper loses its parent when the browser ends.
fn find(
    processes: &[Process],
    profile: &Path,
    note: Option<&Note>,
    me: u32,
    known: &mut HashSet<Id>,
) -> Result<Found> {
    let running = |id: &Id| processes.iter().any(|p| p.id == *id);
    if let Some(note) = note
        && processes.iter().any(|p| p.id == note.browser && p.uses())
    {
        ensure!(
            note.sq.pid == me || !running(&note.sq),
            "Another sq (process {}) is using the browser profile {}. Stop it, then try again.",
            note.sq.pid,
            profile.display()
        );
        known.insert(note.browser.clone());
    }
    let mut family: HashSet<u32> = known
        .iter()
        .filter(|id| running(id))
        .map(|id| id.pid)
        .collect();
    while let Some(child) = processes
        .iter()
        .find(|p| family.contains(&p.parent) && !family.contains(&p.id.pid))
    {
        family.insert(child.id.pid);
        // A browser can start other programs, such as one that opens a download.
        if child.uses() || child.is_helper() {
            known.insert(child.id.clone());
        }
    }
    let mut found = Found::default();
    for process in processes {
        if known.contains(&process.id) {
            found.ours.push(process.id.clone());
        } else if process.uses() {
            ensure!(
                process.is_helper(),
                "Another program (process {}) is using the browser profile {}. Close it, then try again.",
                process.id.pid,
                profile.display()
            );
            found.others.push(process.id.clone());
        }
    }
    Ok(found)
}

/// Makes the profile free for a new browser: ends one that an earlier sq left running, and removes
/// the locks of one that is gone.
pub(crate) async fn end(profile: &Path) -> Result<()> {
    let me = std::process::id();
    let note: Option<Note> = fs::read(profile.join(NOTE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let mut known = HashSet::new();
    // Each wait starts after the signal was sent, however long reading the processes takes.
    let (mut asked, mut forced, begun) = (None::<Instant>, None::<Instant>, Instant::now());
    loop {
        let processes = processes(profile).await?;
        let found = match find(&processes, profile, note.as_ref(), me, &mut known) {
            // Not ours to end. But it may just be closing, such as the browser of an older sq that
            // was updated a moment ago.
            Err(_) if asked.is_none() && begun.elapsed() < CLOSE => {
                sleep(Duration::from_millis(100)).await;
                continue;
            }
            found => found?,
        };
        if found.ours.is_empty() && found.others.is_empty() {
            break;
        }
        if found.ours.is_empty() {
            ensure!(
                asked.unwrap_or(begun).elapsed() < CLOSE + KILL,
                still_used(profile, &found)
            );
        } else if let Some(forced) = forced {
            ensure!(forced.elapsed() < KILL, still_used(profile, &found));
        } else if let Some(asked) = asked {
            if asked.elapsed() >= CLOSE {
                for id in &found.ours {
                    signal(id, Signal::KILL)?;
                }
                forced = Some(Instant::now());
            }
        } else {
            eprintln!("Closing a browser left running by an earlier sq");
            // On macOS the app starts its real browser process itself. Ask both.
            for process in processes
                .iter()
                .filter(|p| known.contains(&p.id) && !p.is_helper())
            {
                signal(&process.id, Signal::TERM)?;
            }
            asked = Some(Instant::now());
        }
        sleep(Duration::from_millis(100)).await;
    }

    remove_locks(profile, &processes(profile).await?)?;
    // One that started in the meantime may have lost its lock just now. Any later one has a lock,
    // and then Chromium itself does not start twice.
    let found = find(
        &processes(profile).await?,
        profile,
        None,
        me,
        &mut HashSet::new(),
    )?;
    ensure!(
        found == Found::default(),
        "Another browser just started on the profile {}. Close it, then try again.",
        profile.display()
    );
    Ok(())
}

fn still_used(profile: &Path, found: &Found) -> String {
    let left: Vec<u32> = found
        .ours
        .iter()
        .chain(&found.others)
        .map(|id| id.pid)
        .collect();
    format!(
        "A browser that was closed is still using the profile {} (processes {left:?}). End them, then try again.",
        profile.display()
    )
}

/// Chromium refuses a profile whose lock names another computer, such as an earlier container.
fn remove_locks(profile: &Path, processes: &[Process]) -> Result<()> {
    if let Ok(lock) = fs::read_link(profile.join("SingletonLock"))
        && let Some((host, pid)) = lock.to_string_lossy().rsplit_once('-')
        && host == rustix::system::uname().nodename().to_string_lossy()
        && let Some(holder) = processes.iter().find(|p| p.id.pid.to_string() == pid)
    {
        // Nothing seems to use the profile. So the number belongs to another program now, or this
        // is a copy of a folder whose browser is running. Stop only if that is not clear.
        let named = format!("{PROFILE}{}", profile.display());
        ensure!(
            holder.on_profile.is_some() && !holder.args.contains(&named),
            "The browser profile {} is locked by process {pid}. Close it, then try again.",
            profile.display()
        );
    }
    for lock in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
        let _ = fs::remove_file(profile.join(lock));
    }
    Ok(())
}

/// Whether a command line names the folder `profile`, given as device and inode. `None` if it
/// names a folder that `stat` does not find.
fn on_profile(
    args: &str,
    profile: (u64, u64),
    stat: impl Fn(&str) -> Option<(u64, u64)>,
) -> Option<bool> {
    let mut on_it = Some(false);
    for (at, _) in args.match_indices(PROFILE) {
        let rest = &args[at + PROFILE.len()..];
        // Paths can contain spaces, so try every place where the argument could end. The longest
        // folder that exists is the right one: "personal 2" also starts with "personal".
        let ends = rest
            .match_indices(' ')
            .map(|(end, _)| end)
            .chain([rest.len()]);
        match ends.rev().find_map(|end| stat(&rest[..end])) {
            Some(folder) if folder == profile => return Some(true),
            Some(_) => {}
            None => on_it = None,
        }
    }
    on_it
}

fn identity(path: impl AsRef<Path>) -> std::io::Result<(u64, u64)> {
    fs::metadata(path).map(|m| (m.dev(), m.ino()))
}

#[cfg(target_os = "linux")]
fn signal(id: &Id, signal: Signal) -> Result<()> {
    use rustix::process::{PidfdFlags, pidfd_open, pidfd_send_signal};
    let pid = i32::try_from(id.pid)
        .ok()
        .and_then(Pid::from_raw)
        .context("Not a process number")?;
    // The handle stays with the process, even if its number is given away now. Without one, a
    // signal could reach another program.
    let handle = match pidfd_open(pid, PidfdFlags::empty()) {
        Err(rustix::io::Errno::SRCH) => return Ok(()),
        handle => handle.with_context(|| {
            format!("A browser left running by an earlier sq (process {}) cannot be closed safely on this system. Close it, then try again", id.pid)
        })?,
    };
    if started(id.pid).is_ok_and(|(_, started)| started == id.started) {
        let _ = pidfd_send_signal(&handle, signal);
    }
    Ok(())
}

/// macOS has no such handles. The process list was read a moment ago.
#[cfg(not(target_os = "linux"))]
fn signal(id: &Id, signal: Signal) -> Result<()> {
    let pid = i32::try_from(id.pid)
        .ok()
        .and_then(Pid::from_raw)
        .context("Not a process number")?;
    let _ = rustix::process::kill_process(pid, signal);
    Ok(())
}

/// Parent and start time. The time counts from the start of the computer, so it includes which.
#[cfg(target_os = "linux")]
fn started(pid: u32) -> std::io::Result<(u32, String)> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat"))?;
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap_or_default();
    // pid (name) state parent ... The name can contain anything.
    let fields: Vec<&str> = stat
        .rsplit_once(')')
        .map(|(_, rest)| rest.split_whitespace().collect())
        .unwrap_or_default();
    let parent = fields.get(1).and_then(|parent| parent.parse().ok());
    match (parent, fields.get(19)) {
        (Some(parent), Some(ticks)) => Ok((parent, format!("{} {ticks}", boot.trim()))),
        _ => Err(std::io::ErrorKind::InvalidData.into()),
    }
}

#[cfg(target_os = "linux")]
async fn processes(profile: &Path) -> Result<Vec<Process>> {
    let me = rustix::process::geteuid().as_raw();
    let profile = identity(profile)?;
    let gone = |e: &std::io::Error| {
        e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(3)
    };
    let mut found = Vec::new();
    for entry in fs::read_dir("/proc").context("Could not list the running programs")? {
        let entry = entry?;
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse().ok()) else {
            continue;
        };
        let read = || Ok((fs::read(entry.path().join("cmdline"))?, started(pid)?));
        let (args, (parent, started)) = match read() {
            Ok(read) => read,
            Err(e) if gone(&e) => continue,
            // Some systems hide other people's programs. Ours must be readable.
            Err(_) if entry.metadata().is_ok_and(|m| m.uid() != me) => continue,
            Err(e) => {
                return Err(e).with_context(|| {
                    format!("Could not check whether process {pid} uses the browser profile")
                });
            }
        };
        let args = String::from_utf8_lossy(&args)
            .trim_end_matches('\0')
            .replace('\0', " ");
        // A container can have another folder at the same path.
        let stat = |path: &str| match identity(format!("/proc/{pid}/root{path}")) {
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => identity(path).ok(),
            other => other.ok(),
        };
        // An ended process that nobody has collected yet has no arguments.
        if !args.is_empty() {
            let on_profile = on_profile(&args, profile, stat);
            found.push(Process {
                id: Id { pid, started },
                parent,
                args,
                on_profile,
            });
        }
    }
    Ok(found)
}

#[cfg(not(target_os = "linux"))]
async fn processes(profile: &Path) -> Result<Vec<Process>> {
    let me = rustix::process::geteuid().as_raw().to_string();
    let profile = identity(profile)?;
    let output = tokio::process::Command::new("/bin/ps")
        .args(["-ww", "-U", &me, "-o", "pid=,ppid=,stat=,lstart=,args="])
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .output()
        .await
        .context("Could not list the running programs")?;
    ensure!(
        output.status.success(),
        "Could not list the running programs: {}",
        output.status
    );
    let mut processes = parse_ps(&String::from_utf8_lossy(&output.stdout));
    for process in &mut processes {
        process.on_profile = on_profile(&process.args, profile, |path| identity(path).ok());
    }
    Ok(processes)
}

#[cfg(any(test, not(target_os = "linux")))]
fn parse_ps(output: &str) -> Vec<Process> {
    let parse = |line: &str| {
        let mut rest = line;
        let mut word = || {
            let (word, after) = rest.trim_start().split_once(' ')?;
            rest = after;
            Some(word.to_string())
        };
        let (pid, parent, state) = (word()?.parse().ok()?, word()?.parse().ok()?, word()?);
        // Such as "Tue Dec 29 10:41:18 2026".
        let started = [word()?, word()?, word()?, word()?, word()?].join(" ");
        let args = rest.trim_start().to_string();
        let id = Id { pid, started };
        (!state.starts_with('Z')).then_some(Process {
            id,
            parent,
            args,
            on_profile: Some(false),
        })
    };
    output.lines().filter_map(parse).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: u32 = 900;

    fn id(pid: u32) -> Id {
        Id {
            pid,
            started: format!("at {pid}"),
        }
    }

    fn process(pid: u32, parent: u32, args: &str) -> Process {
        Process {
            id: id(pid),
            parent,
            args: args.into(),
            on_profile: Some(args.contains("=/p")),
        }
    }

    fn run(processes: &[Process], note: Option<(u32, u32)>) -> Result<Found, String> {
        let note = note.map(|(sq, browser)| Note {
            sq: id(sq),
            browser: id(browser),
        });
        find(
            processes,
            Path::new("/p"),
            note.as_ref(),
            ME,
            &mut HashSet::new(),
        )
        .map_err(|e| e.to_string())
    }

    const BROWSER: &str = "/chrome --squishy-no-sidecar --user-data-dir=/p about:blank";
    const HELPER: &str = "/chrome --type=utility --user-data-dir=/p";

    #[test]
    fn only_the_noted_browser_and_its_helpers_are_ours() {
        let all = [
            process(10, 1, BROWSER),
            process(11, 10, BROWSER),
            process(12, 11, HELPER),
            process(13, 11, "/chrome --type=zygote"),
            process(14, 13, "/chrome --type=renderer"),
            process(15, 11, "/usr/bin/viewer download.pdf"),
            process(16, 1, "/chrome --user-data-dir=/other"),
        ];
        let ours = [10, 11, 12, 13, 14].map(id).to_vec();
        assert_eq!(
            run(&all, Some((9, 10))),
            Ok(Found {
                ours,
                others: vec![]
            })
        );
        // One that this sq started itself and that is still closing.
        let mine = [process(ME, 1, "sq serve"), process(10, ME, BROWSER)];
        assert_eq!(run(&mine, Some((ME, 10))).unwrap().ours, [id(10)]);
    }

    #[test]
    fn anything_else_on_the_profile_stops_the_launch() {
        let browser = process(10, 1, BROWSER);
        // The same options as ours prove nothing.
        for note in [None, Some((9, 8))] {
            let error = run(std::slice::from_ref(&browser), note).unwrap_err();
            assert!(error.contains("Another program (process 10)"), "{error}");
        }
        // The number was ours, but it is another process now.
        let mut later = browser.clone();
        later.id.started = "later".into();
        assert!(run(&[later], Some((9, 10))).is_err());
        let sq = process(9, 1, "/opt/my sq/sq-dev serve");
        let error = run(&[sq, browser.clone()], Some((9, 10))).unwrap_err();
        assert!(error.contains("Another sq (process 9)"), "{error}");
        // A second browser next to ours.
        assert!(run(&[browser, process(20, 1, BROWSER)], Some((9, 10))).is_err());
        // Helpers without their browser are waited for, not ended.
        let orphan = run(&[process(12, 1, HELPER)], Some((9, 10))).unwrap();
        assert_eq!(
            orphan,
            Found {
                ours: vec![],
                others: vec![id(12)]
            }
        );
    }

    #[test]
    fn helpers_stay_ours_after_the_browser_ended() {
        let note = Note {
            sq: id(9),
            browser: id(10),
        };
        let mut known = HashSet::new();
        let mut look =
            |all: &[Process]| find(all, Path::new("/p"), Some(&note), ME, &mut known).unwrap();
        look(&[process(10, 1, BROWSER), process(12, 10, HELPER)]);
        let after = look(&[process(12, 1, HELPER), process(13, 1, HELPER)]);
        assert_eq!(
            after,
            Found {
                ours: vec![id(12)],
                others: vec![id(13)]
            }
        );
    }

    #[test]
    fn the_profile_is_matched_exactly() {
        let folders = [("/a b/p", 1), ("/a b/p 2", 2), ("/a b/p2", 3), ("/link", 1)];
        let stat = |path: &str| folders.iter().find(|f| f.0 == path).map(|f| (0, f.1));
        for (args, expected) in [
            ("chrome --user-data-dir=/a b/p about:blank", Some(true)),
            ("chrome --user-data-dir=/a b/p", Some(true)),
            ("chrome --user-data-dir=/link --x", Some(true)),
            ("chrome --user-data-dir=/a b/p 2 about:blank", Some(false)),
            ("chrome --user-data-dir=/a b/p2", Some(false)),
            ("vim /a b/p", Some(false)),
            ("chrome --user-data-dir=./p", None),
            ("chrome --user-data-dir=/a b/gone", None),
        ] {
            assert_eq!(on_profile(args, (0, 1), stat), expected, "{args}");
        }
    }

    #[test]
    fn ps_lines_are_read_with_spaces_in_arguments() {
        let lines = "    7     1 Ss   Tue Dec 29 10:41:18 2026     /Apps/My App --a=b c\n\
                     812 7 Z Tue Dec  1 10:41:18 2026 <defunct>\nbroken\n";
        let read = parse_ps(lines);
        assert_eq!(read.len(), 1);
        assert_eq!(
            read[0].id,
            Id {
                pid: 7,
                started: "Tue Dec 29 10:41:18 2026".into()
            }
        );
        assert_eq!(
            (read[0].parent, read[0].args.as_str()),
            (1, "/Apps/My App --a=b c")
        );
    }

    #[tokio::test]
    async fn a_live_lock_is_kept_and_a_stale_one_removed() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let lock = dir.path().join("SingletonLock");
        let host = rustix::system::uname()
            .nodename()
            .to_string_lossy()
            .into_owned();
        let mut holder = process(77, 1, "/chrome --user-data-dir=./relative");
        holder.on_profile = None;
        std::os::unix::fs::symlink(format!("{host}-77"), &lock)?;
        assert!(remove_locks(dir.path(), std::slice::from_ref(&holder)).is_err());
        assert!(lock.symlink_metadata().is_ok());
        // Another program has the number now, or the folder is a copy of one that is in use.
        for args in ["/usr/bin/other", "/chrome --user-data-dir=/original"] {
            remove_locks(dir.path(), &[process(77, 1, args)])?;
            assert!(lock.symlink_metadata().is_err());
            std::os::unix::fs::symlink(format!("{host}-77"), &lock)?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_noted_process_is_ended_and_a_reused_number_is_not() -> Result<()> {
        let dir = tempfile::tempdir()?;
        // Not a child of this process, so not what it started.
        assert!(note(dir.path(), 1).await.is_err());
        let mut child = tokio::process::Command::new("sleep").arg("60").spawn()?;
        let pid = child.id().context("pid")?;
        note(dir.path(), pid).await?;
        let note: Note = serde_json::from_slice(&fs::read(dir.path().join(NOTE))?)?;
        assert_eq!((note.sq.pid, note.browser.pid), (std::process::id(), pid));
        if cfg!(target_os = "linux") {
            signal(
                &Id {
                    pid,
                    started: "another time".into(),
                },
                Signal::KILL,
            )?;
            sleep(Duration::from_millis(200)).await;
            assert!(child.try_wait()?.is_none());
        }
        signal(&note.browser, Signal::KILL)?;
        tokio::time::timeout(Duration::from_secs(5), child.wait()).await??;
        Ok(())
    }

    /// A program with the given arguments that does nothing.
    fn stand_in(args: &[String]) -> Result<tokio::process::Child> {
        Ok(tokio::process::Command::new("/bin/sh")
            .args(["-c", "while :; do sleep 0.2; done", "chrome"])
            .args(args)
            .kill_on_drop(true)
            .spawn()?)
    }

    async fn identify(profile: &Path, child: &tokio::process::Child) -> Result<Id> {
        let pid = child.id().context("pid")?;
        let all = processes(profile).await?;
        let process = all.into_iter().find(|p| p.id.pid == pid);
        Ok(process.context("not running")?.id)
    }

    #[tokio::test]
    async fn the_browser_of_another_running_sq_is_left_alone() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let on_it = format!("{PROFILE}{}", dir.path().display());
        let (mut sq, mut browser) = (stand_in(&[])?, stand_in(&[on_it])?);
        let note = Note {
            sq: identify(dir.path(), &sq).await?,
            browser: identify(dir.path(), &browser).await?,
        };
        fs::write(dir.path().join(NOTE), serde_json::to_vec(&note)?)?;
        let begun = Instant::now();
        let error = end(dir.path()).await.unwrap_err().to_string();
        assert!(error.contains("Another sq"), "{error}");
        assert!(begun.elapsed() >= CLOSE);
        assert!(sq.try_wait()?.is_none() && browser.try_wait()?.is_none());
        // Once that sq is gone, its browser is a leftover.
        sq.kill().await?;
        let (ended, _) = tokio::join!(end(dir.path()), browser.wait());
        ended
    }

    #[tokio::test]
    async fn helpers_without_their_browser_are_waited_for_and_never_ended() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let on_it = format!("{PROFILE}{}", dir.path().display());
        let mut helper = stand_in(&["--type=utility".into(), on_it])?;
        let begun = Instant::now();
        let error = end(dir.path()).await.unwrap_err().to_string();
        assert!(error.contains("is still using the profile"), "{error}");
        assert!(begun.elapsed() >= CLOSE + KILL);
        assert!(helper.try_wait()?.is_none());
        let (ended, _) = tokio::join!(end(dir.path()), async {
            sleep(Duration::from_secs(1)).await;
            helper.kill().await
        });
        ended
    }
}
