use crate::sftp_client::{
    decode_remote_path, escape_remote_name, resolve_remote_path_bytes, SftpClient, SftpFileType,
};
use crate::*;
use time::OffsetDateTime;

// The native file browser reads a directory over the SFTP protocol itself.
// It used to read the text the OpenSSH sftp client prints for `ls -la`, and
// that text cannot describe every name: a name may hold a line feed, an
// arrow, a quote or bytes that are not text, and a reader that splits the
// text on whitespace named a different file than the one the user picked.
// On the wire a name is a length-prefixed byte string, so the name the
// server sends is the name the operation uses.
//
// The client starts the system ssh in subsystem mode (`ssh -s <host> sftp`)
// with the configuration file the native transport already wrote, so the
// host, the key, the known-hosts file and the control socket are exactly the
// ones the app already trusts.
//
// Names are bytes. A name that is not plain text is shown escaped, and the
// escaped form is read back into the same bytes before it is used, so an
// action lands on the file the listing named.

/// The root of the host, in bytes.
fn remote_root(host: &BackendHostConnection) -> Vec<u8> {
    host.sftp_root.as_deref().unwrap_or("/").as_bytes().to_vec()
}

/// The bytes of a path the renderer asked for. The renderer sends the
/// escaped form the listing showed, and the escape is read back here.
fn remote_path(host: &BackendHostConnection, pathname: &str) -> Result<Vec<u8>, String> {
    let requested = decode_remote_path(pathname)?;
    Ok(resolve_remote_path_bytes(&remote_root(host), &requested))
}

/// The moment a server reported, in the form the rest of the app uses.
fn remote_timestamp(seconds: u32) -> Option<String> {
    let timestamp = OffsetDateTime::from_unix_timestamp(i64::from(seconds)).ok()?;
    crate::native_transport::format_utc_timestamp(timestamp).ok()
}

/// The permission bits of an entry, in the octal form the listing shows.
fn remote_permissions(permissions: Option<u32>) -> Option<String> {
    permissions.map(|permissions| format!("{:o}", permissions & 0o7777))
}

/// The last segment of a path, for the name a download is offered under.
fn remote_basename(path: &[u8]) -> String {
    let name = path
        .iter()
        .rposition(|byte| *byte == b'/')
        .map(|position| &path[position + 1..])
        .unwrap_or(path);
    String::from_utf8_lossy(name).into_owned()
}

#[tauri::command]
pub async fn terminal_workspace_sftp_list_directory(
    request: SftpPathRequest,
) -> Result<SftpDirectoryResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_ssh_host(&request.host)?;
        let target_path = remote_path(&request.host, &request.path)?;

        with_native_ssh_control_session(&request.host, &next_native_session_id(), |context| {
            let mut client = SftpClient::spawn(&context.config_path, &context.target_alias)?;
            client.handshake()?;
            // The server says where the directory really is, so the listing is
            // of the directory the path names and not of a path this side
            // guessed at.
            let real_path = client.realpath(&target_path)?;
            let listing = client.list_directory(&real_path)?;

            let mut entries: Vec<RemoteFileEntry> = Vec::with_capacity(listing.len());
            for entry in listing {
                if entry.name.is_empty()
                    || entry.name.as_slice() == b"."
                    || entry.name.as_slice() == b".."
                {
                    continue;
                }

                let mut full_path = target_path.clone();
                if !full_path.ends_with(b"/") {
                    full_path.push(b'/');
                }
                full_path.extend_from_slice(&entry.name);

                let file_type = entry.attributes.file_type();
                let linked = file_type == SftpFileType::SymbolicLink;
                let mut kind = if file_type == SftpFileType::Directory {
                    "directory"
                } else {
                    "file"
                };
                if linked {
                    // A link says that it is a link. Whether it points at a
                    // directory is a question for the server, and the answer
                    // decides whether the browser may go into it.
                    if let Ok(target) = client.stat(&full_path, true) {
                        if target.file_type() == SftpFileType::Directory {
                            kind = "directory";
                        }
                    }
                }

                entries.push(RemoteFileEntry {
                    kind: kind.to_string(),
                    linked,
                    modified_at: entry.attributes.modified_at.and_then(remote_timestamp),
                    name: escape_remote_name(&entry.name),
                    path: escape_remote_name(&full_path),
                    permissions: remote_permissions(entry.attributes.permissions),
                    size: entry.attributes.size.unwrap_or(0),
                });
            }
            sort_sftp_entries(&mut entries);

            Ok(SftpDirectoryResponse {
                entries,
                path: escape_remote_name(&target_path),
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn terminal_workspace_sftp_create_directory(
    request: SftpPathRequest,
) -> Result<BackendPathResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_ssh_host(&request.host)?;
        let target_path = remote_path(&request.host, &request.path)?;

        with_native_ssh_control_session(&request.host, &next_native_session_id(), |context| {
            let mut client = SftpClient::spawn(&context.config_path, &context.target_alias)?;
            client.handshake()?;
            client.create_directory(&target_path)?;
            Ok(BackendPathResponse {
                ok: true,
                path: escape_remote_name(&target_path),
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn terminal_workspace_sftp_rename_entry(
    request: SftpRenameRequest,
) -> Result<BackendPathResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_ssh_host(&request.host)?;
        let source_path = remote_path(&request.host, &request.current_path)?;
        let target_path = remote_path(&request.host, &request.next_path)?;

        with_native_ssh_control_session(&request.host, &next_native_session_id(), |context| {
            let mut client = SftpClient::spawn(&context.config_path, &context.target_alias)?;
            client.handshake()?;
            client.rename(&source_path, &target_path)?;
            Ok(BackendPathResponse {
                ok: true,
                path: escape_remote_name(&target_path),
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn terminal_workspace_sftp_delete_entry(
    request: SftpDeleteRequest,
) -> Result<BackendBooleanResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_ssh_host(&request.host)?;
        let target_path = remote_path(&request.host, &request.path)?;

        with_native_ssh_control_session(&request.host, &next_native_session_id(), |context| {
            let mut client = SftpClient::spawn(&context.config_path, &context.target_alias)?;
            client.handshake()?;
            if request.is_directory {
                client.remove_directory(&target_path)?;
            } else {
                client.remove(&target_path)?;
            }
            Ok(BackendBooleanResponse {
                ok: true,
                pending: None,
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn terminal_workspace_sftp_upload_file(
    request: SftpUploadRequest,
) -> Result<BackendPathResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_ssh_host(&request.host)?;
        // The name the queue showed is the name the file is written under, so
        // it is the path the renderer sent. The name travels with the request
        // as well, and it is what the path falls back to.
        let requested = if request.path.trim().is_empty() {
            request.filename.as_str()
        } else {
            request.path.as_str()
        };
        let target_path = remote_path(&request.host, requested)?;
        let contents = BASE64_STANDARD
            .decode(request.contents_base64.as_bytes())
            .map_err(|error| error.to_string())?;

        with_native_ssh_control_session(&request.host, &next_native_session_id(), |context| {
            let mut client = SftpClient::spawn(&context.config_path, &context.target_alias)?;
            client.handshake()?;
            client.write_file(&target_path, &contents)?;
            Ok(BackendPathResponse {
                ok: true,
                path: escape_remote_name(&target_path),
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn terminal_workspace_sftp_download_file(
    request: SftpPathRequest,
) -> Result<BackendBinaryResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_ssh_host(&request.host)?;
        let target_path = remote_path(&request.host, &request.path)?;

        with_native_ssh_control_session(&request.host, &next_native_session_id(), |context| {
            let mut client = SftpClient::spawn(&context.config_path, &context.target_alias)?;
            client.handshake()?;
            let bytes = client.read_file(&target_path)?;
            let filename = sanitize_filename(&remote_basename(&target_path));
            Ok(BackendBinaryResponse {
                base64_body: BASE64_STANDARD.encode(bytes),
                content_disposition: Some(format!("attachment; filename=\"{filename}\"")),
                content_type: Some("application/octet-stream".to_string()),
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}
