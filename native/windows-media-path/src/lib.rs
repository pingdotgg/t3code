#![cfg(windows)]

use napi::{Error, Result, bindgen_prelude::Utf16String};
use napi_derive::napi;
use std::{ffi::c_void, io, ptr};

type Handle = *mut c_void;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(name: *const u16) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> *mut c_void;
    fn GetFinalPathNameByHandleW(handle: Handle, path: *mut u16, len: u32, flags: u32) -> u32;
}

#[napi]
pub fn windows_handle_matches_path(fd: i32, expected: Utf16String) -> Result<bool> {
    if fd < 0 {
        return Err(Error::from_reason("Invalid media file descriptor."));
    }

    // Node and Electron export libuv; its CRT owns the descriptor table.
    let exe = unsafe { GetModuleHandleW(ptr::null()) };
    if exe.is_null() {
        return Err(Error::from_reason(
            "Could not locate the running Node executable.",
        ));
    }
    let symbol = unsafe { GetProcAddress(exe, c"uv_get_osfhandle".as_ptr().cast()) };
    if symbol.is_null() {
        return Err(Error::from_reason(
            "The runtime does not export uv_get_osfhandle.",
        ));
    }
    let get_os_handle =
        unsafe { std::mem::transmute::<_, unsafe extern "C" fn(i32) -> Handle>(symbol) };
    let handle = unsafe { get_os_handle(fd) };
    if handle.is_null() || handle as isize == -1 {
        return Err(Error::from_reason(
            "Could not obtain the Windows media file handle.",
        ));
    }

    let mut buffer = vec![0u16; expected.len() + 1];
    // Zero flags request the normalized, fully resolved DOS path of this handle.
    let len =
        unsafe { GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0) };
    if len == 0 {
        return Err(Error::from_reason(format!(
            "Could not resolve the Windows media file handle path: {}",
            io::Error::last_os_error()
        )));
    }
    Ok(len as usize == expected.len() && buffer[..expected.len()] == *expected)
}
