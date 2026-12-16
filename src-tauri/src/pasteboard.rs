//! Synchronous AppKit and Image I/O bridge. Decode only on a blocking worker.
use crate::image_clips::{ImageClip, READ_FAILED, TOO_LARGE};
use core_foundation::{
    base::TCFType,
    data::{CFData, CFDataRef},
};
use std::{
    ffi::{c_char, CString},
    ptr,
};

pub enum Clip {
    Text(String),
    Image(Vec<u8>),
}

extern "C" {
    fn tc_frontmost_name() -> CFDataRef;
    fn tc_change_count() -> i64;
    fn tc_read_clip(images: bool, data: *mut CFDataRef) -> i32;
    fn tc_normalize(
        bytes: *const u8,
        len: usize,
        w: *mut u32,
        h: *mut u32,
        hash: *mut u8,
        png: *mut CFDataRef,
    ) -> i32;
    fn tc_preview(bytes: *const u8, len: usize, limit: usize) -> CFDataRef;
    fn tc_copy_protected(bytes: *const u8, len: usize, expected: i64) -> i64;
    fn tc_copy_png(bytes: *const u8, len: usize, expected: i64) -> i64;
    fn tc_activate_target(identifier: *const c_char) -> i32;
    fn tc_paste_clip(pid: i32, count: i64) -> bool;
}

// SAFETY: every non-null output from pasteboard.m is a retained NSData.
unsafe fn take_data(data: CFDataRef) -> Result<Vec<u8>, &'static str> {
    if data.is_null() {
        return Err(READ_FAILED);
    }
    Ok(CFData::wrap_under_create_rule(data).bytes().to_vec())
}

pub fn frontmost_name() -> Option<String> {
    String::from_utf8(unsafe { take_data(tc_frontmost_name()) }.ok()?).ok()
}

pub fn change_count() -> i64 {
    unsafe { tc_change_count() }
}

pub fn read(images: bool) -> Result<Option<Clip>, &'static str> {
    let mut data = ptr::null();
    unsafe {
        match tc_read_clip(images, &mut data) {
            0 => Ok(None),
            1 => Ok(Some(Clip::Text(
                String::from_utf8(take_data(data)?).map_err(|_| READ_FAILED)?,
            ))),
            2 => Ok(Some(Clip::Image(take_data(data)?))),
            -2 => Err(TOO_LARGE),
            _ => Err(READ_FAILED),
        }
    }
}

pub fn preview(bytes: &[u8], limit: usize) -> Result<Vec<u8>, &'static str> {
    unsafe { take_data(tc_preview(bytes.as_ptr(), bytes.len(), limit)) }
}

pub fn normalize(bytes: Vec<u8>) -> Result<ImageClip, &'static str> {
    let (mut width, mut height, mut hash, mut data) = (0, 0, [0u8; 32], ptr::null());
    let png = unsafe {
        match tc_normalize(
            bytes.as_ptr(),
            bytes.len(),
            &mut width,
            &mut height,
            hash.as_mut_ptr(),
            &mut data,
        ) {
            0 => take_data(data)?,
            -2 => return Err(TOO_LARGE),
            _ => return Err(READ_FAILED),
        }
    };
    drop(bytes);
    let thumbnail = preview(&png, 480)?;
    Ok(ImageClip {
        width,
        height,
        hash,
        png,
        thumbnail,
    })
}

pub fn copy(bytes: &[u8], expected: i64) -> Result<i64, &'static str> {
    let count = unsafe { tc_copy_png(bytes.as_ptr(), bytes.len(), expected) };
    if count == -2 {
        return Err("클립보드가 바뀌어 복사를 중단했습니다.");
    }
    if count < 0 {
        Err("이미지를 복사할 수 없습니다.")
    } else {
        Ok(count)
    }
}

pub fn copy_protected(text: &str, expected: i64) -> Result<i64, &'static str> {
    // SAFETY: the bridge copies the borrowed UTF-8 bytes synchronously.
    match unsafe { tc_copy_protected(text.as_ptr(), text.len(), expected) } {
        -2 => Err("클립보드가 바뀌어 복사를 중단했습니다."),
        count if count < 0 => Err("보호된 기록을 복사할 수 없습니다."),
        count => Ok(count),
    }
}

pub fn activate(identifier: &str) -> Option<i32> {
    let id = CString::new(identifier).ok()?;
    let pid = unsafe { tc_activate_target(id.as_ptr()) };
    (pid > 0).then_some(pid)
}

pub fn paste(pid: i32, count: i64) -> bool {
    unsafe { tc_paste_clip(pid, count) }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_io_round_trip_keeps_pixels_and_generates_smaller_preview() {
        let png = include_bytes!("../icons/128x128@2x.png").to_vec();
        let image = normalize(png).unwrap();
        let thumb = preview(&image.png, 64).unwrap();
        let small = normalize(thumb).unwrap();
        assert_eq!((small.width, small.height), (64, 64));
        let round_trip = normalize(image.png).unwrap();
        assert_eq!((round_trip.width, round_trip.height), (256, 256));
        assert_eq!(round_trip.hash, image.hash);
        assert!(normalize(vec![1, 2, 3]).is_err());
    }
}
