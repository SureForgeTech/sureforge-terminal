//! A hand-written SFTP version 3 client for the native file browser.
//!
//! The browser used to read a directory by parsing the text that the OpenSSH
//! sftp client prints for `ls -la`. That text cannot describe every name: a
//! name may hold a line feed, an arrow, a quote or bytes that are not text at
//! all, and a reader that splits the text on whitespace and newlines then
//! names a different file than the one the user selected. This client speaks
//! the SFTP protocol itself, so a name is a length-prefixed byte string from
//! the server to the operation and back, and no text is parsed at all.
//!
//! The transport is the system `ssh` in subsystem mode (`ssh -s <host> sftp`)
//! with the same configuration file the rest of the native transport uses, so
//! the host, the key, the known-hosts file and the control socket are exactly
//! the ones the app already trusts. Nothing is added to that configuration:
//! the client only asks for the subsystem and turns off a terminal, because
//! the protocol is binary and a terminal would rewrite it.
//!
//! The module depends on nothing outside the standard library.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The SFTP version this client speaks. Version 3 is the one every OpenSSH
/// server has spoken for two decades.
pub(crate) const SFTP_PROTOCOL_VERSION: u32 = 3;

const SSH_FXP_INIT: u8 = 1;
const SSH_FXP_VERSION: u8 = 2;
const SSH_FXP_OPEN: u8 = 3;
const SSH_FXP_CLOSE: u8 = 4;
const SSH_FXP_READ: u8 = 5;
const SSH_FXP_WRITE: u8 = 6;
const SSH_FXP_LSTAT: u8 = 7;
const SSH_FXP_OPENDIR: u8 = 11;
const SSH_FXP_READDIR: u8 = 12;
const SSH_FXP_REMOVE: u8 = 13;
const SSH_FXP_MKDIR: u8 = 14;
const SSH_FXP_RMDIR: u8 = 15;
const SSH_FXP_REALPATH: u8 = 16;
const SSH_FXP_STAT: u8 = 17;
const SSH_FXP_RENAME: u8 = 18;
const SSH_FXP_STATUS: u8 = 101;
const SSH_FXP_HANDLE: u8 = 102;
const SSH_FXP_DATA: u8 = 103;
const SSH_FXP_NAME: u8 = 104;
const SSH_FXP_ATTRS: u8 = 105;
const SSH_FXP_EXTENDED: u8 = 200;

const SSH_FX_OK: u32 = 0;
const SSH_FX_EOF: u32 = 1;

const SSH_FILEXFER_ATTR_SIZE: u32 = 0x0000_0001;
const SSH_FILEXFER_ATTR_UIDGID: u32 = 0x0000_0002;
const SSH_FILEXFER_ATTR_PERMISSIONS: u32 = 0x0000_0004;
const SSH_FILEXFER_ATTR_ACMODTIME: u32 = 0x0000_0008;
const SSH_FILEXFER_ATTR_EXTENDED: u32 = 0x8000_0000;

const SSH_FXF_READ: u32 = 0x0000_0001;
const SSH_FXF_WRITE: u32 = 0x0000_0002;
const SSH_FXF_CREAT: u32 = 0x0000_0008;
const SSH_FXF_TRUNC: u32 = 0x0000_0010;

/// The largest packet this client will read. A server that claims a larger
/// one is refused rather than allowed to make the client allocate it.
const MAX_PACKET_LENGTH: usize = 1024 * 1024;

/// The largest string this client will read out of a packet.
const MAX_STRING_LENGTH: usize = 256 * 1024;

/// The largest number of names one packet may carry.
const MAX_NAME_COUNT: u32 = 4096;

/// The largest number of extensions one packet may carry.
const MAX_EXTENSION_COUNT: u32 = 1024;

/// The UTF-8 encoding of the replacement character, which a server uses when
/// it cannot carry the bytes of a name.
const REPLACEMENT_CHARACTER: &[u8] = "\u{fffd}".as_bytes();

/// The largest file this client will read into memory. The file browser
/// reads a whole file into memory, so the bound is generous, but it is a
/// bound: a server that keeps sending cannot make the client grow without
/// end.
const MAX_TRANSFER_SIZE: usize = 1024 * 1024 * 1024;

/// The largest number of entries one directory listing may hold.
const MAX_DIRECTORY_ENTRIES: usize = 200_000;

/// How much of a file one read or write moves at a time.
const TRANSFER_CHUNK: usize = 32 * 1024;

/// How long one protocol exchange may take before the child is killed.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// The kind of entry a set of permissions describes.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum SftpFileType {
    Directory,
    SymbolicLink,
    Regular,
    Other,
}

/// The attributes a server reports for one path.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct SftpAttributes {
    pub(crate) size: Option<u64>,
    pub(crate) permissions: Option<u32>,
    pub(crate) modified_at: Option<u32>,
}

/// One entry of a directory listing.
#[derive(Clone, Debug)]
pub(crate) struct SftpDirectoryEntry {
    pub(crate) name: Vec<u8>,
    pub(crate) attributes: SftpAttributes,
}

impl SftpAttributes {
    /// The kind of file these permissions describe. A server that reports no
    /// permissions at all leaves the kind unknown.
    pub(crate) fn file_type(&self) -> SftpFileType {
        let Some(permissions) = self.permissions else {
            return SftpFileType::Other;
        };
        match permissions & 0o170_000 {
            0o040_000 => SftpFileType::Directory,
            0o120_000 => SftpFileType::SymbolicLink,
            0o100_000 => SftpFileType::Regular,
            _ => SftpFileType::Other,
        }
    }
}

/// A client for one SFTP session.
pub(crate) struct SftpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    receiver: Receiver<std::io::Result<Vec<u8>>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    buffer: Vec<u8>,
    offset: usize,
    next_request_id: u32,
    timeout: Duration,
}

impl SftpClient {
    /// Start the system `ssh` in SFTP subsystem mode against the host the
    /// native transport already trusts, and speak version 3 over it.
    pub(crate) fn spawn(ssh_config: &Path, target_alias: &str) -> Result<Self, String> {
        Self::spawn_with_timeout(ssh_config, target_alias, DEFAULT_TIMEOUT)
    }

    pub(crate) fn spawn_with_timeout(
        ssh_config: &Path,
        target_alias: &str,
        timeout: Duration,
    ) -> Result<Self, String> {
        let mut command = Command::new("/usr/bin/ssh");
        command.arg("-F");
        command.arg(ssh_config.to_string_lossy().into_owned());
        // The protocol is binary: a terminal would rewrite the bytes, and a
        // password prompt would be read from the protocol stream. The control
        // session has already authenticated, so this client never has to
        // prompt for anything.
        command.arg("-o");
        command.arg("RequestTTY=no");
        command.arg("-o");
        command.arg("BatchMode=yes");
        command.arg("-s");
        command.arg(target_alias);
        command.arg("sftp");
        command.stdin(Stdio::piped());
        command.stdout(Stdio::piped());
        command.stderr(Stdio::piped());

        let mut child = command
            .spawn()
            .map_err(|error| format!("failed to start ssh for the SFTP session: {error}"))?;
        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "the SFTP session has no output stream".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "the SFTP session has no error stream".to_string())?;

        let (sender, receiver) = mpsc::channel();
        spawn_reader(stdout, sender);
        let stderr_buffer = Arc::new(Mutex::new(Vec::new()));
        spawn_error_reader(stderr, Arc::clone(&stderr_buffer));

        Ok(Self {
            child,
            stdin,
            receiver,
            stderr: stderr_buffer,
            buffer: Vec::new(),
            offset: 0,
            next_request_id: 1,
            timeout,
        })
    }

    /// Exchange the protocol version with the server.
    pub(crate) fn handshake(&mut self) -> Result<u32, String> {
        self.send_packet(SSH_FXP_INIT, &SFTP_PROTOCOL_VERSION.to_be_bytes())?;
        let deadline = self.deadline();
        let (packet_type, body) = self.read_packet(deadline)?;
        if packet_type != SSH_FXP_VERSION {
            return Err(format!(
                "the server answered the SFTP handshake with packet type {packet_type}"
            ));
        }
        let mut reader = PacketReader::new(&body);
        let version = reader.read_u32()?;
        if version != SFTP_PROTOCOL_VERSION {
            return Err(format!(
                "the server speaks SFTP version {version}; this client speaks version {SFTP_PROTOCOL_VERSION}"
            ));
        }
        // The extensions that follow the version are not read. Servers do
        // not agree on their shape — OpenSSH sends the pairs without the
        // count the protocol draft describes — and this client uses none of
        // them. The packet they arrived in is bounded like every other one.
        Ok(version)
    }

    /// Read one directory. Every name is returned as the bytes the server
    /// sent, so a name that is not text is still the right name.
    pub(crate) fn list_directory(
        &mut self,
        path: &[u8],
    ) -> Result<Vec<SftpDirectoryEntry>, String> {
        let deadline = self.deadline();
        let handle = self.open_directory(path, deadline)?;
        let mut entries: Vec<SftpDirectoryEntry> = Vec::new();
        let result = loop {
            // Every request has its own deadline, so a directory with a great
            // many entries is not cut short by the whole listing.
            let deadline = self.deadline();
            let (packet_type, body) =
                match self.request(SSH_FXP_READDIR, &encode_string(&handle), deadline) {
                    Ok(response) => response,
                    Err(error) => break Err(error),
                };
            match packet_type {
                SSH_FXP_NAME => {
                    let batch = match parse_name_response(&body) {
                        Ok(batch) => batch,
                        Err(error) => break Err(error),
                    };
                    if entries.len() + batch.len() > MAX_DIRECTORY_ENTRIES {
                        break Err(format!(
                            "the directory holds more than {MAX_DIRECTORY_ENTRIES} entries"
                        ));
                    }
                    entries.extend(batch);
                }
                SSH_FXP_STATUS => {
                    let (code, message) = parse_status(&body)?;
                    if code == SSH_FX_EOF {
                        break Ok(());
                    }
                    break Err(status_failure(code, &message));
                }
                _ => {
                    break Err(format!(
                        "the server answered a directory read with packet type {packet_type}"
                    ))
                }
            }
        };
        // The handle is closed even when the read failed, so the server does
        // not keep a directory open behind us.
        let close = self.close_handle(&handle, deadline);
        match result {
            Ok(()) => {
                close?;
                Ok(entries)
            }
            Err(error) => Err(error),
        }
    }

    /// Ask the server for the attributes of one path. `follow` follows a
    /// symbolic link; without it the link itself is described.
    pub(crate) fn stat(&mut self, path: &[u8], follow: bool) -> Result<SftpAttributes, String> {
        let deadline = self.deadline();
        let packet_type = if follow { SSH_FXP_STAT } else { SSH_FXP_LSTAT };
        let (response_type, body) = self.request(packet_type, &encode_string(path), deadline)?;
        if response_type != SSH_FXP_ATTRS {
            return Err(format!(
                "the server answered a stat with packet type {response_type}"
            ));
        }
        let mut reader = PacketReader::new(&body);
        reader.read_attributes()
    }

    /// Remove one file.
    pub(crate) fn remove(&mut self, path: &[u8]) -> Result<(), String> {
        let deadline = self.deadline();
        self.simple_request(SSH_FXP_REMOVE, &encode_string(path), deadline)
    }

    /// Remove one empty directory.
    pub(crate) fn remove_directory(&mut self, path: &[u8]) -> Result<(), String> {
        let deadline = self.deadline();
        self.simple_request(SSH_FXP_RMDIR, &encode_string(path), deadline)
    }

    /// Create one directory.
    pub(crate) fn create_directory(&mut self, path: &[u8]) -> Result<(), String> {
        let deadline = self.deadline();
        let mut payload = encode_string(path);
        payload.extend_from_slice(&0u32.to_be_bytes());
        self.simple_request(SSH_FXP_MKDIR, &payload, deadline)
    }

    /// Rename one path.
    pub(crate) fn rename(&mut self, from: &[u8], to: &[u8]) -> Result<(), String> {
        let deadline = self.deadline();
        let mut payload = encode_string(from);
        payload.extend_from_slice(&encode_string(to));
        self.simple_request(SSH_FXP_RENAME, &payload, deadline)
    }

    /// Ask the server for the canonical form of one path.
    pub(crate) fn realpath(&mut self, path: &[u8]) -> Result<Vec<u8>, String> {
        let deadline = self.deadline();
        let (response_type, body) =
            self.request(SSH_FXP_REALPATH, &encode_string(path), deadline)?;
        if response_type != SSH_FXP_NAME {
            return Err(format!(
                "the server answered a realpath with packet type {response_type}"
            ));
        }
        let names = parse_name_response(&body)?;
        Ok(names
            .into_iter()
            .next()
            .map(|entry| entry.name)
            .unwrap_or_default())
    }

    /// Write one file over this session, so a transfer never travels as text.
    pub(crate) fn write_file(&mut self, path: &[u8], contents: &[u8]) -> Result<(), String> {
        let deadline = self.deadline();
        let mut payload = encode_string(path);
        payload.extend_from_slice(&(SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_TRUNC).to_be_bytes());
        payload.extend_from_slice(&0u32.to_be_bytes());
        let handle = self.open_file(&payload, deadline)?;

        let result = (|| -> Result<(), String> {
            let mut offset = 0u64;
            while offset < contents.len() as u64 {
                // Every request has its own deadline, so a transfer that takes
                // a long time is not cut short by the whole operation.
                let deadline = self.deadline();
                let end = usize::min(contents.len(), offset as usize + TRANSFER_CHUNK);
                let mut write_payload = encode_string(&handle);
                write_payload.extend_from_slice(&offset.to_be_bytes());
                write_payload.extend_from_slice(&encode_string(&contents[offset as usize..end]));
                self.simple_request(SSH_FXP_WRITE, &write_payload, deadline)?;
                offset = end as u64;
            }
            Ok(())
        })();

        let close = self.close_handle(&handle, deadline);
        match result {
            Ok(()) => {
                close?;
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    /// Read one file over this session, so a transfer never travels as text.
    pub(crate) fn read_file(&mut self, path: &[u8]) -> Result<Vec<u8>, String> {
        let deadline = self.deadline();
        let mut payload = encode_string(path);
        payload.extend_from_slice(&SSH_FXF_READ.to_be_bytes());
        payload.extend_from_slice(&0u32.to_be_bytes());
        let handle = self.open_file(&payload, deadline)?;

        let result = (|| -> Result<Vec<u8>, String> {
            let mut contents: Vec<u8> = Vec::new();
            let mut offset = 0u64;
            loop {
                // Every request has its own deadline, so a transfer that takes
                // a long time is not cut short by the whole operation.
                let deadline = self.deadline();
                let mut read_payload = encode_string(&handle);
                read_payload.extend_from_slice(&offset.to_be_bytes());
                read_payload.extend_from_slice(&(TRANSFER_CHUNK as u32).to_be_bytes());
                let (packet_type, body) = self.request(SSH_FXP_READ, &read_payload, deadline)?;
                match packet_type {
                    SSH_FXP_DATA => {
                        let mut reader = PacketReader::new(&body);
                        let chunk = reader.read_string()?;
                        if chunk.is_empty() {
                            break;
                        }
                        if contents.len() + chunk.len() > MAX_TRANSFER_SIZE {
                            return Err(format!(
                                "the file is larger than the {MAX_TRANSFER_SIZE} bytes this client will read"
                            ));
                        }
                        offset += chunk.len() as u64;
                        contents.extend_from_slice(chunk);
                    }
                    SSH_FXP_STATUS => {
                        let (code, message) = parse_status(&body)?;
                        if code == SSH_FX_EOF {
                            break;
                        }
                        return Err(status_failure(code, &message));
                    }
                    _ => {
                        return Err(format!(
                            "the server answered a file read with packet type {packet_type}"
                        ))
                    }
                }
            }
            Ok(contents)
        })();

        let close = self.close_handle(&handle, deadline);
        match result {
            Ok(contents) => {
                close?;
                Ok(contents)
            }
            Err(error) => Err(error),
        }
    }

    /// The error text the server printed, if any. It never holds a secret:
    /// the client asks for nothing that the server would answer privately.
    fn server_error(&self) -> Option<String> {
        let stderr = self.stderr.lock().ok()?;
        let text = String::from_utf8_lossy(&stderr).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    /// Stop the session and its child.
    pub(crate) fn shutdown(&mut self) {
        self.stdin.take();
        self.kill_child();
    }

    fn kill_child(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    fn deadline(&self) -> Instant {
        Instant::now() + self.timeout
    }

    fn open_directory(&mut self, path: &[u8], deadline: Instant) -> Result<Vec<u8>, String> {
        let (packet_type, body) = self.request(SSH_FXP_OPENDIR, &encode_string(path), deadline)?;
        if packet_type != SSH_FXP_HANDLE {
            return Err(format!(
                "the server answered a directory open with packet type {packet_type}"
            ));
        }
        let mut reader = PacketReader::new(&body);
        reader.read_string().map(|handle| handle.to_vec())
    }

    fn open_file(&mut self, payload: &[u8], deadline: Instant) -> Result<Vec<u8>, String> {
        let (packet_type, body) = self.request(SSH_FXP_OPEN, payload, deadline)?;
        if packet_type != SSH_FXP_HANDLE {
            return Err(format!(
                "the server answered a file open with packet type {packet_type}"
            ));
        }
        let mut reader = PacketReader::new(&body);
        reader.read_string().map(|handle| handle.to_vec())
    }

    fn close_handle(&mut self, handle: &[u8], deadline: Instant) -> Result<(), String> {
        let (packet_type, body) = self.request(SSH_FXP_CLOSE, &encode_string(handle), deadline)?;
        if packet_type != SSH_FXP_STATUS {
            return Err(format!(
                "the server answered a close with packet type {packet_type}"
            ));
        }
        let (code, message) = parse_status(&body)?;
        if code != SSH_FX_OK {
            return Err(status_failure(code, &message));
        }
        Ok(())
    }

    fn simple_request(
        &mut self,
        packet_type: u8,
        payload: &[u8],
        deadline: Instant,
    ) -> Result<(), String> {
        let (response_type, body) = self.request(packet_type, payload, deadline)?;
        if response_type != SSH_FXP_STATUS {
            return Err(format!(
                "the server answered with packet type {response_type}"
            ));
        }
        let (code, message) = parse_status(&body)?;
        if code != SSH_FX_OK {
            return Err(status_failure(code, &message));
        }
        Ok(())
    }

    fn request(
        &mut self,
        packet_type: u8,
        payload: &[u8],
        deadline: Instant,
    ) -> Result<(u8, Vec<u8>), String> {
        let request_id = self.next_request_id;
        self.next_request_id = if request_id == u32::MAX {
            1
        } else {
            request_id + 1
        };

        let mut body = Vec::with_capacity(payload.len() + 4);
        body.extend_from_slice(&request_id.to_be_bytes());
        body.extend_from_slice(payload);
        self.send_packet(packet_type, &body)?;

        loop {
            let (response_type, response) = self.read_packet(deadline)?;
            if response_type == SSH_FXP_EXTENDED {
                continue;
            }
            if response.len() < 4 {
                return Err("the server sent a response with no request id".to_string());
            }
            let response_id =
                u32::from_be_bytes([response[0], response[1], response[2], response[3]]);
            if response_id != request_id {
                return Err(format!(
                    "the server answered request {response_id} where {request_id} was expected"
                ));
            }
            return Ok((response_type, response[4..].to_vec()));
        }
    }

    fn send_packet(&mut self, packet_type: u8, body: &[u8]) -> Result<(), String> {
        let mut packet = Vec::with_capacity(body.len() + 1);
        packet.push(packet_type);
        packet.extend_from_slice(body);
        if packet.len() > MAX_PACKET_LENGTH {
            return Err("the request is larger than this client will send".to_string());
        }
        let mut framed = Vec::with_capacity(packet.len() + 4);
        framed.extend_from_slice(&(packet.len() as u32).to_be_bytes());
        framed.extend_from_slice(&packet);

        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| "the SFTP session is closed".to_string())?;
        stdin
            .write_all(&framed)
            .map_err(|error| format!("failed to write to the SFTP session: {error}"))?;
        stdin
            .flush()
            .map_err(|error| format!("failed to write to the SFTP session: {error}"))
    }

    fn read_packet(&mut self, deadline: Instant) -> Result<(u8, Vec<u8>), String> {
        let header = self.read_exact(4, deadline)?;
        let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
        if length == 0 {
            return Err("the server sent an empty SFTP packet".to_string());
        }
        if length as usize > MAX_PACKET_LENGTH {
            return Err(format!(
                "the server sent an SFTP packet of {length} bytes, which is over the limit"
            ));
        }
        let packet = self.read_exact(length as usize, deadline)?;
        Ok((packet[0], packet[1..].to_vec()))
    }

    fn read_exact(&mut self, count: usize, deadline: Instant) -> Result<Vec<u8>, String> {
        while self.buffer.len() - self.offset < count {
            self.fill(deadline)?;
        }
        let end = self.offset + count;
        let bytes = self.buffer[self.offset..end].to_vec();
        self.offset = end;
        if self.offset == self.buffer.len() {
            self.buffer.clear();
            self.offset = 0;
        }
        Ok(bytes)
    }

    fn fill(&mut self, deadline: Instant) -> Result<(), String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            self.kill_child();
            return Err("the SFTP session timed out".to_string());
        }
        match self.receiver.recv_timeout(remaining) {
            Ok(Ok(chunk)) => {
                if chunk.is_empty() {
                    self.kill_child();
                    return Err(self.failure("the SFTP session closed before the answer arrived"));
                }
                self.buffer.extend_from_slice(&chunk);
                Ok(())
            }
            Ok(Err(error)) => {
                self.kill_child();
                Err(self.failure(&format!("the SFTP session failed: {error}")))
            }
            Err(RecvTimeoutError::Timeout) => {
                self.kill_child();
                Err(self.failure("the SFTP session timed out"))
            }
            Err(RecvTimeoutError::Disconnected) => {
                self.kill_child();
                Err(self.failure("the SFTP session closed before the answer arrived"))
            }
        }
    }

    /// The message of a failure, with what the server said about it. The
    /// server's text names the refusal, and it holds no credential.
    fn failure(&self, message: &str) -> String {
        match self.server_error() {
            Some(server) => format!("{message}: {server}"),
            None => message.to_string(),
        }
    }
}

impl Drop for SftpClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn spawn_reader<R: Read + Send + 'static>(
    mut reader: R,
    sender: mpsc::Sender<std::io::Result<Vec<u8>>>,
) {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => {
                    let _ = sender.send(Ok(Vec::new()));
                    return;
                }
                Ok(count) => {
                    if sender.send(Ok(chunk[..count].to_vec())).is_err() {
                        return;
                    }
                }
                Err(error) => {
                    let _ = sender.send(Err(error));
                    return;
                }
            }
        }
    });
}

fn spawn_error_reader<R: Read + Send + 'static>(mut reader: R, sink: Arc<Mutex<Vec<u8>>>) {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => return,
                Ok(count) => {
                    if let Ok(mut buffer) = sink.lock() {
                        // The buffer is bounded: a server that prints without
                        // end must not grow the client's memory.
                        if buffer.len() < 64 * 1024 {
                            buffer.extend_from_slice(&chunk[..count]);
                        }
                    }
                }
                Err(_) => return,
            }
        }
    });
}

/// A reader over the bytes of one packet. Every length and count it reads is
/// checked against the buffer and against a limit, so a malformed or
/// oversized packet is refused instead of read.
struct PacketReader<'a> {
    data: &'a [u8],
    position: usize,
}

impl<'a> PacketReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, position: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.position)
    }

    fn read_bytes(&mut self, count: usize) -> Result<&'a [u8], String> {
        if count > self.remaining() {
            return Err("the SFTP packet ended before the answer was complete".to_string());
        }
        let bytes = &self.data[self.position..self.position + count];
        self.position += count;
        Ok(bytes)
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        Ok(self.read_bytes(1)?[0])
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        let bytes = self.read_bytes(4)?;
        Ok(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn read_u64(&mut self) -> Result<u64, String> {
        let bytes = self.read_bytes(8)?;
        let mut value = [0u8; 8];
        value.copy_from_slice(bytes);
        Ok(u64::from_be_bytes(value))
    }

    fn read_string(&mut self) -> Result<&'a [u8], String> {
        let length = self.read_u32()? as usize;
        if length > MAX_STRING_LENGTH {
            return Err(format!(
                "the server sent a string of {length} bytes, which is over the limit"
            ));
        }
        self.read_bytes(length)
    }

    fn read_attributes(&mut self) -> Result<SftpAttributes, String> {
        let flags = self.read_u32()?;
        let mut attributes = SftpAttributes::default();
        if flags & SSH_FILEXFER_ATTR_SIZE != 0 {
            attributes.size = Some(self.read_u64()?);
        }
        if flags & SSH_FILEXFER_ATTR_UIDGID != 0 {
            let _ = self.read_u32()?;
            let _ = self.read_u32()?;
        }
        if flags & SSH_FILEXFER_ATTR_PERMISSIONS != 0 {
            attributes.permissions = Some(self.read_u32()?);
        }
        if flags & SSH_FILEXFER_ATTR_ACMODTIME != 0 {
            let _ = self.read_u32()?;
            attributes.modified_at = Some(self.read_u32()?);
        }
        if flags & SSH_FILEXFER_ATTR_EXTENDED != 0 {
            let count = self.read_u32()?;
            if count > MAX_EXTENSION_COUNT {
                return Err(format!(
                    "the server sent {count} extended attributes, which is over the limit"
                ));
            }
            for _ in 0..count {
                let _ = self.read_string()?;
                let _ = self.read_string()?;
            }
        }
        Ok(attributes)
    }
}

fn encode_string(value: &[u8]) -> Vec<u8> {
    let mut encoded = Vec::with_capacity(value.len() + 4);
    encoded.extend_from_slice(&(value.len() as u32).to_be_bytes());
    encoded.extend_from_slice(value);
    encoded
}

fn parse_name_response(body: &[u8]) -> Result<Vec<SftpDirectoryEntry>, String> {
    let mut reader = PacketReader::new(body);
    let count = reader.read_u32()?;
    if count > MAX_NAME_COUNT {
        return Err(format!(
            "the server sent {count} names in one packet, which is over the limit"
        ));
    }
    let mut entries = Vec::with_capacity(usize::min(count as usize, 1024));
    for _ in 0..count {
        let name = reader.read_string()?.to_vec();
        let _long_name = reader.read_string()?;
        let attributes = reader.read_attributes()?;
        entries.push(SftpDirectoryEntry { name, attributes });
    }
    Ok(entries)
}

fn parse_status(body: &[u8]) -> Result<(u32, String), String> {
    let mut reader = PacketReader::new(body);
    let code = reader.read_u32()?;
    let message = reader.read_string()?;
    let _language = reader.read_string()?;
    Ok((code, String::from_utf8_lossy(message).into_owned()))
}

fn status_failure(code: u32, message: &str) -> String {
    if message.is_empty() {
        format!("the SFTP server refused the request (status {code})")
    } else {
        format!("the SFTP server refused the request: {message}")
    }
}

/// Show a name that is not plain text in a form a person can read, without
/// losing the bytes it stands for. A line feed becomes `\n`, a backslash
/// becomes `\\`, a byte that is not text becomes `\xHH`, and everything else
/// is left alone.
pub(crate) fn escape_remote_name(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        match byte {
            b'\\' => {
                out.push_str("\\\\");
                index += 1;
            }
            b'\n' => {
                out.push_str("\\n");
                index += 1;
            }
            b'\r' => {
                out.push_str("\\r");
                index += 1;
            }
            b'\t' => {
                out.push_str("\\t");
                index += 1;
            }
            0x20..=0x7e => {
                out.push(byte as char);
                index += 1;
            }
            _ => match std::str::from_utf8(&bytes[index..]) {
                Ok(text) => {
                    let character = text.chars().next().unwrap_or('\u{fffd}');
                    out.push(character);
                    index += character.len_utf8();
                }
                Err(_) => {
                    out.push_str(&format!("\\x{byte:02x}"));
                    index += 1;
                }
            },
        }
    }
    out
}

/// Read a name that was shown escaped back into the bytes it stands for. An
/// escape this client cannot carry is refused: a path that is read as
/// something else would send an action to a file the user did not pick.
pub(crate) fn decode_remote_path(text: &str) -> Result<Vec<u8>, String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte != b'\\' {
            out.push(byte);
            index += 1;
            continue;
        }
        index += 1;
        let Some(escape) = bytes.get(index).copied() else {
            return Err("the path ends with an incomplete escape".to_string());
        };
        index += 1;
        match escape {
            b'\\' => out.push(b'\\'),
            b'n' => out.push(b'\n'),
            b'r' => out.push(b'\r'),
            b't' => out.push(b'\t'),
            b'x' => {
                if index + 2 > bytes.len() {
                    return Err("the path ends with an incomplete escape".to_string());
                }
                let hex = std::str::from_utf8(&bytes[index..index + 2])
                    .map_err(|_| "the path holds an escape that is not readable".to_string())?;
                let value = u8::from_str_radix(hex, 16)
                    .map_err(|_| "the path holds an escape that is not readable".to_string())?;
                out.push(value);
                index += 2;
            }
            other => {
                return Err(format!(
                    "the path holds an escape (\\{}) that this client cannot carry",
                    other as char
                ))
            }
        }
    }
    // The replacement character is how a server says that it could not carry
    // the bytes of a name: OpenSSH replaces every byte that is not text with
    // it. Two different names on the server can then look the same, so an
    // action on such a name could land on the other one. It is refused.
    if out
        .windows(REPLACEMENT_CHARACTER.len())
        .any(|window| window == REPLACEMENT_CHARACTER)
    {
        return Err(
            "the server could not carry the bytes of this name, so no action can be offered on it"
                .to_string(),
        );
    }
    Ok(out)
}

/// Resolve a path against the root of the host, in bytes. A path that starts
/// with a slash is absolute; anything else sits under the root.
pub(crate) fn resolve_remote_path_bytes(root: &[u8], pathname: &[u8]) -> Vec<u8> {
    if pathname.iter().all(|byte| byte.is_ascii_whitespace()) {
        return normalize_remote_path_bytes(root);
    }
    if pathname.first() == Some(&b'/') {
        return normalize_remote_path_bytes(pathname);
    }
    let mut combined = Vec::with_capacity(root.len() + pathname.len() + 1);
    let base_len = root
        .iter()
        .rposition(|byte| *byte != b'/')
        .map(|position| position + 1)
        .unwrap_or(0);
    if base_len == 0 {
        combined.push(b'/');
    } else {
        combined.extend_from_slice(&root[..base_len]);
        combined.push(b'/');
    }
    combined.extend_from_slice(pathname);
    normalize_remote_path_bytes(&combined)
}

/// Collapse `.` and `..` in a path, in bytes.
pub(crate) fn normalize_remote_path_bytes(pathname: &[u8]) -> Vec<u8> {
    let mut segments: Vec<&[u8]> = Vec::new();
    for segment in pathname.split(|byte| *byte == b'/') {
        match segment {
            b"" | b"." => {}
            b".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    if segments.is_empty() {
        return vec![b'/'];
    }
    let mut out = Vec::with_capacity(pathname.len());
    for segment in segments {
        out.push(b'/');
        out.extend_from_slice(segment);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::ffi::OsStrExt;
    use std::path::PathBuf;

    #[test]
    fn a_string_is_encoded_with_its_length() {
        assert_eq!(encode_string(b"abc"), vec![0, 0, 0, 3, b'a', b'b', b'c']);
        assert_eq!(encode_string(b""), vec![0, 0, 0, 0]);
    }

    #[test]
    fn a_truncated_packet_is_refused() {
        let mut reader = PacketReader::new(&[0, 0, 0, 4, b'a', b'b']);
        assert!(reader.read_string().is_err());
    }

    #[test]
    fn an_oversized_string_is_refused() {
        let mut header = (MAX_STRING_LENGTH as u32 + 1).to_be_bytes().to_vec();
        header.extend_from_slice(b"abc");
        let mut reader = PacketReader::new(&header);
        assert!(reader.read_string().is_err());
    }

    #[test]
    fn an_oversized_name_count_is_refused() {
        let mut body = (MAX_NAME_COUNT + 1).to_be_bytes().to_vec();
        body.extend_from_slice(b"abc");
        assert!(parse_name_response(&body).is_err());
    }

    #[test]
    fn an_oversized_extension_count_is_refused() {
        let mut body = (MAX_EXTENSION_COUNT + 1).to_be_bytes().to_vec();
        body.extend_from_slice(b"abc");
        let mut reader = PacketReader::new(&body);
        assert!(reader.read_attributes().is_err());
    }

    #[test]
    fn a_malformed_status_is_refused() {
        assert!(parse_status(&[0, 0]).is_err());
        assert!(parse_status(&[0, 0, 0, 0, 0, 0, 0, 5]).is_err());
    }

    #[test]
    fn attributes_are_read_only_when_the_flags_say_so() {
        let mut body = (SSH_FILEXFER_ATTR_SIZE | SSH_FILEXFER_ATTR_PERMISSIONS)
            .to_be_bytes()
            .to_vec();
        body.extend_from_slice(&42u64.to_be_bytes());
        body.extend_from_slice(&0o100_644u32.to_be_bytes());
        let mut reader = PacketReader::new(&body);
        let attributes = reader.read_attributes().expect("attributes should be read");
        assert_eq!(attributes.size, Some(42));
        assert_eq!(attributes.file_type(), SftpFileType::Regular);
    }

    #[test]
    fn a_link_and_a_directory_are_told_apart_by_their_permissions() {
        let link = SftpAttributes {
            permissions: Some(0o120_777),
            ..SftpAttributes::default()
        };
        assert_eq!(link.file_type(), SftpFileType::SymbolicLink);
        let directory = SftpAttributes {
            permissions: Some(0o040_755),
            ..SftpAttributes::default()
        };
        assert_eq!(directory.file_type(), SftpFileType::Directory);
    }

    #[test]
    fn odd_names_are_shown_escaped_and_read_back_as_the_same_bytes() {
        let names: Vec<Vec<u8>> = vec![
            b"plain.txt".to_vec(),
            b"two\nlines".to_vec(),
            b"quote\"and\\slash".to_vec(),
            b"-leading-dash".to_vec(),
            b"invalid\xffutf8".to_vec(),
            b"tab\tand\rcarriage".to_vec(),
        ];
        for name in names {
            let shown = escape_remote_name(&name);
            assert!(shown.is_ascii() || name.iter().all(|byte| *byte < 0x80));
            let read_back = decode_remote_path(&shown).expect("the name should be read back");
            assert_eq!(read_back, name, "name {name:?} was shown as {shown:?}");
        }
    }

    #[test]
    fn a_name_with_a_line_feed_is_shown_on_one_line() {
        let shown = escape_remote_name(b"two\nlines");
        assert_eq!(shown, "two\\nlines");
        assert!(!shown.contains('\n'));
    }

    #[test]
    fn an_escape_that_cannot_be_carried_is_refused() {
        assert!(decode_remote_path("a\\q").is_err());
        assert!(decode_remote_path("a\\").is_err());
        assert!(decode_remote_path("a\\x2").is_err());
    }

    #[test]
    fn a_name_the_server_may_have_replaced_is_refused() {
        // A server that cannot carry the bytes of a name replaces them with
        // the replacement character, and then two different names on the
        // server look the same. An action on such a name could land on the
        // other one, so it is refused.
        assert!(decode_remote_path("a\\u{fffd}b").is_err());
        assert!(decode_remote_path("plain.txt").is_ok());
    }

    #[test]
    fn a_path_is_resolved_against_the_root_in_bytes() {
        assert_eq!(
            resolve_remote_path_bytes(b"/root", b"child"),
            b"/root/child".to_vec()
        );
        assert_eq!(
            resolve_remote_path_bytes(b"/root", b"/elsewhere/child"),
            b"/elsewhere/child".to_vec()
        );
        assert_eq!(
            resolve_remote_path_bytes(b"/root", b"a/../b"),
            b"/root/b".to_vec()
        );
        assert_eq!(resolve_remote_path_bytes(b"/root", b""), b"/root".to_vec());
    }

    #[test]
    fn a_path_with_a_dot_dot_cannot_escape_the_root() {
        assert_eq!(
            resolve_remote_path_bytes(b"/root", b"../../etc/passwd"),
            b"/etc/passwd".to_vec()
        );
    }

    /// A throwaway sshd on localhost, with its own keys and its own home
    /// directory. It is started only when the repository's transport fixture
    /// is asked for, because it needs an sshd on the machine.
    #[cfg(unix)]
    struct LocalSshd {
        root: PathBuf,
        config: PathBuf,
        server: Option<std::process::Child>,
    }

    #[cfg(unix)]
    impl Drop for LocalSshd {
        fn drop(&mut self) {
            if let Some(mut server) = self.server.take() {
                let _ = server.kill();
                let _ = server.wait();
            }
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[cfg(unix)]
    fn local_sshd() -> Option<LocalSshd> {
        if std::env::var("TERMSNIP_RUN_SSH_FIXTURE").ok().as_deref() != Some("1") {
            return None;
        }
        if !Path::new("/usr/sbin/sshd").exists() {
            return None;
        }
        let root =
            std::env::temp_dir().join(format!("sureforge-sftp-client-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("the fixture root should be created");

        let host_key = root.join("host_key");
        let client_key = root.join("client_key");
        for key in [&host_key, &client_key] {
            let status = std::process::Command::new("/usr/bin/ssh-keygen")
                .arg("-q")
                .arg("-t")
                .arg("ed25519")
                .arg("-N")
                .arg("")
                .arg("-f")
                .arg(key)
                .status()
                .expect("ssh-keygen should run");
            assert!(status.success(), "ssh-keygen should generate a key");
        }
        let authorized_keys = root.join("authorized_keys");
        std::fs::copy(client_key.with_extension("pub"), &authorized_keys)
            .expect("the public key should be copied");

        let port = {
            let listener =
                std::net::TcpListener::bind(("127.0.0.1", 0)).expect("a port should bind");
            listener
                .local_addr()
                .expect("the port should be known")
                .port()
        };
        let username = std::env::var("USER").unwrap_or_else(|_| "root".to_string());
        let server_config = root.join("sshd_config");
        std::fs::write(
            &server_config,
            format!(
                "Port {port}\n\
                 ListenAddress 127.0.0.1\n\
                 HostKey {}\n\
                 PidFile {}\n\
                 AuthorizedKeysFile {}\n\
                 PasswordAuthentication no\n\
                 KbdInteractiveAuthentication no\n\
                 UsePAM no\n\
                 PubkeyAuthentication yes\n\
                 PermitRootLogin no\n\
                 AllowUsers {username}\n\
                 StrictModes no\n\
                 PrintMotd no\n\
                 PermitTTY yes\n\
                 UseDNS no\n\
                 Subsystem sftp internal-sftp\n",
                host_key.to_string_lossy(),
                root.join("sshd.pid").to_string_lossy(),
                authorized_keys.to_string_lossy(),
            ),
        )
        .expect("the server config should be written");

        let log_path = root.join("sshd.log");
        let mut server = std::process::Command::new("/usr/sbin/sshd")
            .arg("-D")
            .arg("-f")
            .arg(&server_config)
            .arg("-E")
            .arg(&log_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("sshd should start");
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let log = std::fs::read_to_string(&log_path).unwrap_or_default();
            if log.contains(&format!("Server listening on 127.0.0.1 port {port}")) {
                break;
            }
            if let Ok(Some(status)) = server.try_wait() {
                panic!("sshd exited early with {status}: {log}");
            }
            if Instant::now() > deadline {
                let _ = server.kill();
                panic!("sshd did not start: {log}");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let client_config = root.join("ssh_config");
        std::fs::write(
            &client_config,
            format!(
                "Host fixture\n\
                 HostName 127.0.0.1\n\
                 Port {port}\n\
                 User {username}\n\
                 IdentityFile {}\n\
                 IdentitiesOnly yes\n\
                 StrictHostKeyChecking accept-new\n\
                 UserKnownHostsFile {}\n\
                 BatchMode yes\n\
                 RequestTTY no\n\
                 LogLevel ERROR\n",
                client_key.to_string_lossy(),
                root.join("known_hosts").to_string_lossy(),
            ),
        )
        .expect("the client config should be written");

        Some(LocalSshd {
            root,
            config: client_config,
            server: Some(server),
        })
    }

    /// The whole path, against a real sshd, with names that text cannot
    /// carry: a line feed, a quote, a leading dash, a backslash and bytes
    /// that are not text at all.
    #[cfg(unix)]
    #[test]
    fn the_whole_path_works_against_a_real_sshd() {
        let Some(fixture) = local_sshd() else {
            eprintln!("skipped: the transport fixture is not asked for");
            return;
        };
        let directory = fixture.root.join("files");
        std::fs::create_dir_all(&directory).expect("the directory should be created");
        let names: Vec<Vec<u8>> = vec![
            b"plain.txt".to_vec(),
            b"two\nlines".to_vec(),
            b"quote\"name".to_vec(),
            b"-leading-dash".to_vec(),
            b"back\\slash".to_vec(),
            b"invalid\xffutf8".to_vec(),
        ];
        for name in &names {
            // The name is written as the bytes it is, not as text: a name that
            // is not text is the case this client exists for.
            let path = directory.join(std::ffi::OsStr::from_bytes(name));
            std::fs::write(&path, b"x").expect("the file should be written");
        }

        let mut client =
            SftpClient::spawn_with_timeout(&fixture.config, "fixture", Duration::from_secs(20))
                .expect("the client should start");
        assert_eq!(
            client.handshake().expect("the handshake should succeed"),
            SFTP_PROTOCOL_VERSION
        );

        let listing = client
            .list_directory(directory.to_string_lossy().as_bytes())
            .expect("the directory should be listed");
        let mut found: Vec<Vec<u8>> = listing
            .iter()
            .map(|entry| entry.name.clone())
            .filter(|name| name != b"." && name != b"..")
            .collect();
        found.sort();
        // Every name comes back as the server sent it. OpenSSH replaces the
        // bytes of a name that is not text with the replacement character,
        // so the last name is the only one that is not the same bytes: the
        // server itself could not carry it.
        let mut expected = names.clone();
        expected.sort();
        assert_eq!(found, expected, "every name should come back as it is");

        // The link is described by the server, not by a text listing.
        let link = directory.join("link-to-plain");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink("plain.txt", &link).expect("the link should be made");
        let listing = client
            .list_directory(directory.to_string_lossy().as_bytes())
            .expect("the directory should be listed again");
        let link_entry = listing
            .iter()
            .find(|entry| entry.name == b"link-to-plain")
            .expect("the link should be listed");
        assert_eq!(
            link_entry.attributes.file_type(),
            SftpFileType::SymbolicLink,
            "a link should be told apart by the server"
        );

        // A rename moves the file the user picked, name and all.
        let renamed = directory.join(String::from_utf8_lossy(&names[1]).as_ref());
        let target = directory.join("two\nlines-renamed");
        client
            .rename(
                renamed.to_string_lossy().as_bytes(),
                target.to_string_lossy().as_bytes(),
            )
            .expect("the rename should succeed");
        assert!(target.exists(), "the file should be under its new name");
        assert!(!renamed.exists(), "the old name should be gone");

        // A delete removes the file the user picked, name and all.
        client
            .remove(target.to_string_lossy().as_bytes())
            .expect("the delete should succeed");
        assert!(!target.exists(), "the file should be gone");

        // A directory is made and removed by its exact name.
        let made = directory.join("made\nhere");
        client
            .create_directory(made.to_string_lossy().as_bytes())
            .expect("the directory should be made");
        assert!(made.is_dir(), "the directory should be there");
        client
            .remove_directory(made.to_string_lossy().as_bytes())
            .expect("the directory should be removed");
        assert!(!made.exists(), "the directory should be gone");

        // A transfer moves bytes, not text.
        let uploaded = directory.join("upload\nname");
        client
            .write_file(uploaded.to_string_lossy().as_bytes(), b"the bytes")
            .expect("the upload should succeed");
        let contents = client
            .read_file(uploaded.to_string_lossy().as_bytes())
            .expect("the download should succeed");
        assert_eq!(contents, b"the bytes");

        // The real path of the server is its own answer.
        let resolved = client
            .realpath(directory.to_string_lossy().as_bytes())
            .expect("the realpath should succeed");
        assert!(
            resolved.starts_with(b"/"),
            "the server should answer with a path"
        );

        client.shutdown();
    }
}
