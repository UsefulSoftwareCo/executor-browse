use anyhow::{Context, Result, ensure};
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    },
};
use zeroize::{Zeroize, Zeroizing};

pub fn protect(key: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    transform(key, true).context("Cannot protect master.key with Windows DPAPI")
}

pub fn unprotect(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    transform(blob, false)
        .context("Cannot open master.key. Use the original Windows account on this PC.")
}

fn transform(bytes: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into()?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // Both APIs only read input and allocate output with LocalAlloc. No machine
    // scope or UI prompts, including when the sidecar starts in headless mode.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        ensure!(!output.pbData.is_null(), "DPAPI returned no data");
        let buffer = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = Zeroizing::new(buffer.to_vec());
        buffer.zeroize();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn protects_the_key_and_rejects_damaged_data() {
        let key = super::super::random_key();
        let mut sealed = super::protect(key.as_ref()).unwrap();
        assert!(!sealed.windows(key.len()).any(|w| w == key.as_ref()));
        assert_eq!(super::unprotect(&sealed).unwrap().as_slice(), key.as_ref());
        let half = sealed.len() / 2;
        sealed.truncate(half);
        assert!(super::unprotect(&sealed).is_err());
        assert!(super::unprotect(key.as_ref()).is_err());
    }
}
