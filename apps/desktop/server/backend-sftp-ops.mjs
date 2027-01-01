import { randomUUID } from "node:crypto";
import { posix as posixPath } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  SFTP_DOWNLOAD_IDLE_TIMEOUT_MS,
  SFTP_DOWNLOAD_TOTAL_TIMEOUT_MS,
  SFTP_UPLOAD_TIMEOUT_MS,
} from "./backend-deadline.mjs";
import { resolveRemotePath, sanitizeFilename } from "./backend-paths.mjs";
import { SftpOperationError, sftpOperationFailure } from "./backend-sftp-failure.mjs";

// How long the listing waits for a link's target before giving up on it.
const LINK_TARGET_TIMEOUT_MS = 2_000;

const FILE_TYPE_MASK = 0o170000;
const DIRECTORY_TYPE = 0o040000;
const LINK_TYPE = 0o120000;

// The permission bits of a file: the set-user-ID, set-group-ID and sticky
// bits travel with the file being replaced, not only the read/write bits.
const PERMISSION_BITS = 0o7777;

/**
 * Whether the server offers OpenSSH's posix-rename extension.
 *
 * A plain SFTP rename fails on many servers when the destination exists, so
 * the upload needs the extension that replaces a file atomically. ssh2 keeps
 * the extensions the server advertised; where it does not, the extended
 * request is attempted and refused, and the plain rename is used instead.
 */
function serverOffersPosixRename(sftp) {
  const advertised = sftp?._extensions?.["posix-rename@openssh.com"];
  if (typeof advertised === "string") {
    return advertised === "1";
  }

  return typeof sftp?.ext_openssh_rename === "function";
}

/**
 * Whether a failure means the server does not implement the extension, as
 * opposed to a rename that was attempted and failed.
 */
function isMissingPosixRename(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  return message.includes("does not support this extended request");
}

export function isDirectory(attrs, longname = "") {
  if (typeof attrs?.mode === "number") {
    return (attrs.mode & FILE_TYPE_MASK) === DIRECTORY_TYPE;
  }

  return longname.startsWith("d");
}

export function isLink(attrs, longname = "") {
  if (typeof attrs?.mode === "number") {
    return (attrs.mode & FILE_TYPE_MASK) === LINK_TYPE;
  }

  return longname.startsWith("l");
}

export function formatPermissions(mode) {
  if (typeof mode !== "number") {
    return undefined;
  }

  return (mode & 0o777).toString(8).padStart(3, "0");
}

export function toIsoTimestamp(unixSeconds) {
  if (typeof unixSeconds !== "number" || Number.isNaN(unixSeconds)) {
    return undefined;
  }

  return new Date(unixSeconds * 1000).toISOString();
}

/**
 * What a link points at.
 *
 * A symlink's own mode says it is a link, not what it points at, so a
 * directory reached through one is listed as a file — and a file browser
 * then offers to download a directory it cannot read. The target is
 * resolved with one stat, and only for the links in a listing, which are
 * few.
 *
 * A link that points at nothing stays a file: there is no target to read,
 * and saying "directory" would send the user into a path that cannot be
 * opened.
 */
async function linkTargetIsDirectory(sftp, entryPath) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    // A target that never answers must not take the listing with it: the
    // link stays a file, and the listing is delivered.
    const timer = setTimeout(() => finish(false), LINK_TARGET_TIMEOUT_MS);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    sftp.stat(entryPath, (error, stats) => {
      if (error || !stats) {
        finish(false);
        return;
      }
      finish(isDirectory(stats));
    });
  });
}

export function createSftpOperations({ withSftp }) {
  async function listRemoteDirectory(host, pathname) {
    return withSftp(host, async ({ sftp }) => {
      const targetPath = resolveRemotePath(host.sftpRoot ?? "/", pathname);
      const entries = await new Promise((resolve, reject) => {
        sftp.readdir(targetPath, (error, list) => {
          if (error) {
            reject(sftpOperationFailure(error));
            return;
          }

          resolve(list ?? []);
        });
      });

      const visible = entries.filter(
        (entry) => entry.filename !== "." && entry.filename !== ".."
      );

      const mapped = [];
      for (const entry of visible) {
        const entryPath = resolveRemotePath(targetPath, entry.filename);
        const linked = isLink(entry.attrs, entry.longname);
        let kind = isDirectory(entry.attrs, entry.longname) ? "directory" : "file";
        if (linked && kind === "file") {
          // A link's own mode says it is a link, not what it points at, so a
          // directory reached through one would be listed as a file — and a
          // file browser would offer to download a directory it cannot read.
          kind = (await linkTargetIsDirectory(sftp, entryPath)) ? "directory" : "file";
        }

        mapped.push({
          name: entry.filename,
          path: entryPath,
          kind,
          size: entry.attrs?.size ?? 0,
          permissions: formatPermissions(entry.attrs?.mode),
          modifiedAt: toIsoTimestamp(entry.attrs?.mtime),
          linked,
        });
      }

      return {
        path: targetPath,
        entries: mapped.sort((left, right) => {
          if (left.kind !== right.kind) {
            return left.kind === "directory" ? -1 : 1;
          }

          return left.name.localeCompare(right.name);
        }),
      };
    });
  }

  async function createRemoteDirectory(host, pathname) {
    return withSftp(host, async ({ sftp }) => {
      const targetPath = resolveRemotePath(host.sftpRoot ?? "/", pathname);

      await new Promise((resolve, reject) => {
        sftp.mkdir(targetPath, (error) => {
          if (error) {
            reject(sftpOperationFailure(error));
            return;
          }

          resolve();
        });
      });

      return targetPath;
    });
  }

  async function renameRemoteEntry(host, currentPath, nextPath) {
    return withSftp(host, async ({ sftp }) => {
      const sourcePath = resolveRemotePath(host.sftpRoot ?? "/", currentPath);
      const targetPath = resolveRemotePath(host.sftpRoot ?? "/", nextPath);

      await new Promise((resolve, reject) => {
        sftp.rename(sourcePath, targetPath, (error) => {
          if (error) {
            reject(sftpOperationFailure(error));
            return;
          }

          resolve();
        });
      });

      return targetPath;
    });
  }

  async function deleteRemoteEntry(host, pathname, isDirectoryEntry) {
    return withSftp(host, async ({ sftp }) => {
      const targetPath = resolveRemotePath(host.sftpRoot ?? "/", pathname);

      await new Promise((resolve, reject) => {
        const done = (error) => {
          if (error) {
            reject(sftpOperationFailure(error));
            return;
          }

          resolve();
        };

        if (isDirectoryEntry) {
          sftp.rmdir(targetPath, done);
        } else {
          sftp.unlink(targetPath, done);
        }
      });
    });
  }

  /**
   * What the upload writes to, and what it replaces.
   *
   * A destination reached through a symbolic link is written THROUGH the
   * link: the link stays a link and the file behind it is replaced. The
   * upload never turns a symbolic link into a regular file.
   *
   * The permissions of the file being replaced are reported, so the
   * replacement can keep them.
   */
  async function describeUploadDestination(sftp, targetPath) {
    let effectivePath = targetPath;
    try {
      const resolved = await realpathRemote(sftp, targetPath);
      if (resolved && resolved !== targetPath) {
        effectivePath = resolved;
      }
    } catch {
      // A destination that is not there cannot be resolved. The open below
      // reports why it cannot be created.
    }

    let stats = null;
    try {
      stats = await statRemote(sftp, effectivePath);
    } catch {
      stats = null;
    }

    return {
      effectivePath,
      exists: Boolean(stats),
      mode: typeof stats?.mode === "number" ? stats.mode & PERMISSION_BITS : undefined,
    };
  }

  /**
   * The name the upload writes to before it replaces the destination.
   *
   * It sits in the same directory, so the rename that follows is on the same
   * filesystem and cannot half succeed. The dot keeps it out of a listing,
   * the random suffix means two uploads never choose the same name, and the
   * file is created with O_EXCL, so a name that did exist is never
   * overwritten.
   */
  function temporaryUploadPath(effectivePath) {
    const directory = posixPath.dirname(effectivePath);
    const base = posixPath.basename(effectivePath);
    return posixPath.join(directory, `.${base}.${randomUUID()}.upload-tmp`);
  }

  /** Remove a file, best effort: the reason the upload failed matters more. */
  async function removeRemoteFile(sftp, pathname) {
    try {
      await new Promise((resolve) => {
        sftp.unlink(pathname, () => resolve());
      });
    } catch {
      // Nothing was written to the file, and the failure that matters is
      // already being reported.
    }
  }

  async function chmodRemoteFile(sftp, pathname, mode) {
    await new Promise((resolve, reject) => {
      sftp.chmod(pathname, mode, (error) => {
        if (error) {
          reject(sftpOperationFailure(error));
          return;
        }

        resolve();
      });
    });
  }

  async function realpathRemote(sftp, pathname) {
    return new Promise((resolve, reject) => {
      sftp.realpath(pathname, (error, resolved) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(resolved);
      });
    });
  }

  async function statRemote(sftp, pathname) {
    return new Promise((resolve, reject) => {
      sftp.stat(pathname, (error, stats) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(stats);
      });
    });
  }

  /**
   * Put the temporary file over the destination.
   *
   * A plain SFTP rename fails on many servers when the destination exists,
   * so the OpenSSH posix-rename extension is used where the server offers
   * it: it replaces the destination atomically, so the previous file is only
   * gone once the new one is in place.
   *
   * The destination is NEVER deleted first. Deleting it would lose the file
   * even when the rename then failed.
   */
  async function replaceRemoteFile(sftp, tempPath, targetPath, destinationExists) {
    if (serverOffersPosixRename(sftp)) {
      try {
        await new Promise((resolve, reject) => {
          sftp.ext_openssh_rename(tempPath, targetPath, (error) => {
            if (error) {
              reject(sftpOperationFailure(error));
              return;
            }

            resolve();
          });
        });
        return;
      } catch (error) {
        // ssh2 refuses the extended request when the server did not
        // advertise it. Any other failure is a real failure and is reported.
        if (!isMissingPosixRename(error)) {
          throw error;
        }
      }
    }

    try {
      await new Promise((resolve, reject) => {
        sftp.rename(tempPath, targetPath, (error) => {
          if (error) {
            reject(sftpOperationFailure(error));
            return;
          }

          resolve();
        });
      });
    } catch (error) {
      if (destinationExists) {
        // The server's plain rename cannot replace an existing file. The
        // previous file is still there, and that is what the user is told.
        throw new SftpOperationError(
          "That server cannot replace an existing file over SFTP, so the upload was not applied and the previous file is unchanged.",
          { statusCode: 501, cause: error }
        );
      }

      throw error;
    }
  }

  async function uploadRemoteFile(host, pathname, contentsBase64) {
    // #182: a TOTAL budget, not idle — sftp.write's single callback exposes no
    // incremental progress to reset against. Sized for the request cap in
    // backend-deadline.mjs.
    return withSftp(host, { timeoutMs: SFTP_UPLOAD_TIMEOUT_MS }, async ({ sftp, onTimeout }) => {
      const targetPath = resolveRemotePath(host.sftpRoot ?? "/", pathname);
      const buffer = Buffer.from(contentsBase64, "base64");

      // #186: the destination is never opened for writing. A plain "w"
      // truncates the file it is about to replace, so an upload that failed
      // half way left an empty file where the old one had been. The upload
      // writes a temporary file beside the destination and puts it in place
      // only after every byte is on the server.
      const destination = await describeUploadDestination(sftp, targetPath);
      const tempPath = temporaryUploadPath(destination.effectivePath);

      const handle = await new Promise((resolve, reject) => {
        // "wx" creates the file and refuses an existing one, so the
        // temporary name cannot collide with anything on the server.
        sftp.open(tempPath, "wx", (error, nextHandle) => {
          if (error) {
            reject(sftpOperationFailure(error));
            return;
          }

          resolve(nextHandle);
        });
      });

      // Best-effort, never awaited: a timeout must not leave a file handle open
      // on the remote. Guarded so it cannot race the normal close below, and the
      // channel/transport teardown that follows is the real guarantee.
      let closeStarted = false;
      onTimeout(() => {
        if (closeStarted) {
          return;
        }
        closeStarted = true;
        sftp.close(handle, () => {});
      });

      let writeError;
      try {
        await new Promise((resolve, reject) => {
          sftp.write(handle, buffer, 0, buffer.length, 0, (error) => {
            if (error) {
              reject(sftpOperationFailure(error));
              return;
            }

            resolve();
          });
        });
      } catch (error) {
        writeError = error;
      }

      // The handle is closed whatever happened. A close failure must not
      // REPLACE the write's failure: the write is the reason the upload
      // failed, and it is the reason the user needs. The close is only
      // reported when the write succeeded.
      closeStarted = true;
      const closeError = await new Promise((resolve) => {
        sftp.close(handle, (error) => resolve(error));
      }).catch((error) => {
        // A close that throws outright, rather than reporting a status, is
        // still a failure — but only when the write succeeded. When the write
        // already failed, the write's reason is the one that matters.
        if (!writeError) {
          throw error;
        }
        return undefined;
      });

      if (writeError) {
        // The upload failed: the temporary file goes, and the file it would
        // have replaced is untouched.
        await removeRemoteFile(sftp, tempPath);
        throw writeError;
      }
      if (closeError) {
        await removeRemoteFile(sftp, tempPath);
        throw sftpOperationFailure(closeError);
      }

      // The file being replaced keeps its permissions: the temporary file
      // takes them over before it takes the destination's place.
      if (destination.mode !== undefined) {
        try {
          await chmodRemoteFile(sftp, tempPath, destination.mode);
        } catch (error) {
          await removeRemoteFile(sftp, tempPath);
          throw error;
        }
      }

      try {
        await replaceRemoteFile(sftp, tempPath, destination.effectivePath, destination.exists);
      } catch (error) {
        await removeRemoteFile(sftp, tempPath);
        throw error;
      }

      return targetPath;
    });
  }

  async function sendRemoteFile(response, host, pathname) {
    // #182: an IDLE deadline, so a large download that is slow but progressing is
    // not killed; only silence ends it.
    // #288: plus an absolute ceiling, because "not idle" is a bar a hostile or
    // broken peer clears by dripping one byte per interval forever. Idle bounds
    // silence; the ceiling bounds the transfer.
    await withSftp(
      host,
      {
        timeoutMs: SFTP_DOWNLOAD_IDLE_TIMEOUT_MS,
        totalTimeoutMs: SFTP_DOWNLOAD_TOTAL_TIMEOUT_MS,
      },
      async ({ sftp, onTimeout, resetDeadline }) => {
        const targetPath = resolveRemotePath(host.sftpRoot ?? "/", pathname);
        const fileStats = await new Promise((resolve, reject) => {
          sftp.stat(targetPath, (error, stats) => {
            if (error) {
              reject(sftpOperationFailure(error));
              return;
            }

            resolve(stats);
          });
        });
        resetDeadline();

        response.writeHead(200, {
          "Content-Disposition": `attachment; filename="${sanitizeFilename(posixPath.basename(targetPath))}"`,
          "Content-Length": String(fileStats.size ?? 0),
          "Content-Type": "application/octet-stream",
        });

        const readStream = sftp.createReadStream(targetPath);
        // Destroyed first so pipeline stops and the remote file handle starts
        // closing before the channel underneath it goes away.
        onTimeout(() => readStream.destroy());
        // Headers — including a Content-Length — are already committed, so the
        // status can no longer be replaced. DESTROY, never end(): end() asserts
        // the response completed normally against a length the body will not
        // reach, leaving the client to notice a framing violation and possibly
        // keeping the connection alive. Destroying aborts it, so the browser's
        // body read rejects and no truncated file reaches the save step.
        onTimeout(() => response.destroy());

        // What counts as progress. `data` is the remote supplying more body.
        // `drain` matters because pipeline pauses the SFTP readable while
        // response.write() applies backpressure — during that pause a slow but
        // alive HTTP consumer produces no `data` at all, and a data-only timer
        // would kill a healthy transfer.
        const onProgress = () => resetDeadline();
        readStream.on("open", onProgress);
        readStream.on("data", onProgress);
        response.on("drain", onProgress);

        try {
          await pipeline(readStream, response);
        } catch (error) {
          // A read failure is an SFTP status failure like any other (the file
          // can vanish between the stat and the open), so it is wrapped the
          // same way. The headers are already committed by this point, so the
          // client sees the transfer fail rather than the message — the stat
          // above is what catches the usual "no such file" before that.
          throw sftpOperationFailure(error);
        } finally {
          readStream.off("open", onProgress);
          readStream.off("data", onProgress);
          response.off("drain", onProgress);
        }
      }
    );
  }

  return {
    listRemoteDirectory,
    createRemoteDirectory,
    renameRemoteEntry,
    deleteRemoteEntry,
    uploadRemoteFile,
    sendRemoteFile,
  };
}
