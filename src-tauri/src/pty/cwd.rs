//! The shell process's *live* working directory, read from the OS rather than
//! from the OSC 7 reports the shell integration sends. OSC 7 only updates when
//! the shell gets a chance to report (a prompt), so a program that changes
//! directory, or a `cd` whose report has not landed yet, leaves it stale — and
//! relative terminal links must resolve against where the shell actually is.

use std::path::PathBuf;

/// Current working directory of `pid`, or `None` when the process is gone, the
/// platform cannot answer, or the directory no longer exists.
pub fn live_cwd(pid: u32) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStringExt;

        let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        // SAFETY: `proc_pidinfo` writes at most `size` bytes into a stack value
        // of exactly that size, which outlives the call.
        let written = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                (&mut info as *mut libc::proc_vnodepathinfo).cast::<libc::c_void>(),
                size,
            )
        };
        if written != size {
            return None;
        }
        // `vip_path` is MAXPATHLEN bytes laid out as `[[c_char; 32]; 32]`, NUL
        // terminated and NUL padded.
        let bytes: Vec<u8> = info
            .pvi_cdir
            .vip_path
            .iter()
            .flatten()
            .take_while(|c| **c != 0)
            .map(|c| *c as u8)
            .collect();
        let path = PathBuf::from(std::ffi::OsString::from_vec(bytes));
        path.is_dir().then_some(path)
    }
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{pid}/cwd"))
            .ok()
            .filter(|path| path.is_dir())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = pid;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_cwd_of_a_live_process() {
        if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
            return;
        }
        assert_eq!(live_cwd(std::process::id()), std::env::current_dir().ok());
    }

    #[test]
    fn an_unknown_process_has_no_cwd() {
        assert_eq!(live_cwd(u32::MAX), None);
    }
}
