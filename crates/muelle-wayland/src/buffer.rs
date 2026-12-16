//! Shared-memory frame buffers: one `wl_shm` pool per dock surface size,
//! backed by an anonymous `memfd`. The app renders into the pool and
//! attaches the buffer (plan-linux.md §7.2).
//!
//! Pixel format is `abgr8888`: in memory that is R,G,B,A per pixel, which is
//! exactly what tiny-skia's premultiplied RGBA pixmaps hold, so frames copy
//! straight through without swizzling.

use std::{fs::File, io, os::fd::AsFd};

use wayland_client::{
    Dispatch, QueueHandle,
    protocol::{wl_buffer, wl_shm, wl_shm_pool},
};

/// A sized shm pool with one buffer already created.
pub struct Pool {
    /// Owns the memfd; the pool keeps its own reference.
    _fd: std::os::fd::OwnedFd,
    /// Writable handle for rendering frames into the pool memory.
    file: File,
    #[allow(dead_code)]
    pool: wl_shm_pool::WlShmPool,
    buffer: wl_buffer::WlBuffer,
    width: u32,
    height: u32,
}

impl Pool {
    /// Creates a memfd of `width * height * 4` bytes, the shm pool over it and
    /// a single `abgr8888` buffer covering the whole pool.
    ///
    /// # Errors
    /// When `memfd_create`/`ftruncate` fail or the pool/buffer requests are
    /// refused by the kernel.
    pub fn new<Q>(
        shm: &wl_shm::WlShm,
        qh: &QueueHandle<Q>,
        width: u32,
        height: u32,
        name: &str,
    ) -> Result<Self, io::Error>
    where
        Q: 'static + Dispatch<wl_shm_pool::WlShmPool, ()> + Dispatch<wl_buffer::WlBuffer, ()>,
    {
        let stride = (width * 4) as i32;
        let size = (width as usize) * (height as usize) * 4;
        let fd = memfd(name, size)?;
        let file = File::from(fd.try_clone()?);
        let pool = shm.create_pool(fd.as_fd(), size as i32, qh, ());
        let buffer = pool.create_buffer(
            0,
            width as i32,
            height as i32,
            stride,
            wl_shm::Format::Abgr8888,
            qh,
            (),
        );
        Ok(Self {
            _fd: fd,
            file,
            pool,
            buffer,
            width,
            height,
        })
    }

    #[must_use]
    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    #[must_use]
    pub fn buffer(&self) -> &wl_buffer::WlBuffer {
        &self.buffer
    }

    /// Copies one rendered frame (little-endian RGBA, premultiplied) into the
    /// pool memory. The slice must be exactly `width * height * 4` bytes.
    ///
    /// # Errors
    /// When the size mismatches or writing the memfd fails.
    pub fn write_frame(&mut self, frame: &[u8]) -> Result<(), io::Error> {
        let expected = (self.width as usize) * (self.height as usize) * 4;
        if frame.len() != expected {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("frame is {} bytes, pool expects {expected}", frame.len()),
            ));
        }
        use std::io::{Seek, SeekFrom, Write};
        self.file.seek(SeekFrom::Start(0))?;
        self.file.write_all(frame)?;
        self.file.seek(SeekFrom::Start(0))?;
        Ok(())
    }
}

/// Creates an anonymous, CLOEXEC file of `size` bytes named for debugging.
/// The size matters: the compositor mmaps the pool at creation, so the
/// memfd must already cover it.
fn memfd(name: &str, size: usize) -> Result<std::os::fd::OwnedFd, io::Error> {
    use std::os::fd::FromRawFd;

    // An empty name is fine for memfd; NUL bytes in the name just drop it.
    let c_name = std::ffi::CString::new(name).unwrap_or_default();
    // SAFETY: memfd_create takes a NUL-terminated name and flags; the fresh
    // descriptor is wrapped in an OwnedFd immediately.
    let fd = unsafe { libc::memfd_create(c_name.as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fd` is a valid fresh descriptor; ftruncate sizes it so the
    // compositor's mmap succeeds.
    let truncated = unsafe { libc::ftruncate(fd, size as i64) };
    // SAFETY: ownership of `fd` transfers to the OwnedFd either way.
    let owned = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
    if truncated < 0 {
        let err = io::Error::last_os_error();
        return Err(err);
    }
    Ok(owned)
}
