import { describe, expect, it, vi } from "vitest";
import { createSftpOperations } from "./backend-sftp-ops.mjs";

// A symlink's own mode says it is a link, not what it points at, so a
// directory reached through one was listed as a file — and a file browser
// then offered to download a directory it cannot read. The listing resolves
// the target of the links it finds, with one stat each.

describe("listing a remote directory", () => {
  const DIRECTORY = 0o040755;
  const FILE = 0o100644;
  const LINK = 0o120777;

  function setup(entries: Array<{ filename: string; mode: number; longname: string }>) {
    const stat = vi.fn((path: string, callback: (error: Error | null, stats?: unknown) => void) => {
      callback(null, { mode: path.endsWith("dir-link") ? DIRECTORY : FILE });
    });
    const readdir = vi.fn((_path: string, callback: (error: Error | null, list?: unknown[]) => void) => {
      callback(null, entries);
    });
    const sftp = { readdir, stat };
    const withSftp = vi.fn(async (_host: unknown, operation: (context: unknown) => unknown) =>
      operation({ sftp })
    );
    const operations = createSftpOperations({ withSftp });
    return { operations, readdir, stat };
  }

  it("lists a link to a directory as a directory", async () => {
    const { operations, stat } = setup([
      { filename: "dir-link", mode: LINK, longname: "lrwxrwxrwx 1 o o 0 Jan 1 00:00 dir-link -> /srv/app" },
    ]);

    const listing = await operations.listRemoteDirectory(
      { hostname: "example.test", sftpRoot: "/" },
      "/"
    );

    expect(listing.entries[0]?.kind).toBe("directory");
    expect(listing.entries[0]?.linked).toBe(true);
    // One stat, for the link.
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it("lists a link to a file as a file", async () => {
    const { operations } = setup([
      { filename: "file-link", mode: LINK, longname: "lrwxrwxrwx 1 o o 0 Jan 1 00:00 file-link -> /srv/notes.txt" },
    ]);

    const listing = await operations.listRemoteDirectory(
      { hostname: "example.test", sftpRoot: "/" },
      "/"
    );

    expect(listing.entries[0]?.kind).toBe("file");
    expect(listing.entries[0]?.linked).toBe(true);
  });

  it("lists a broken link as a file", async () => {
    const { operations, stat } = setup([
      { filename: "broken-link", mode: LINK, longname: "lrwxrwxrwx 1 o o 0 Jan 1 00:00 broken-link -> /gone" },
    ]);
    stat.mockImplementation((_path, callback) => {
      callback(new Error("No such file"));
    });

    const listing = await operations.listRemoteDirectory(
      { hostname: "example.test", sftpRoot: "/" },
      "/"
    );

    expect(listing.entries[0]?.kind).toBe("file");
  });

  it("delivers the listing when a link's target never answers", async () => {
    // A target that never answers must not take the listing with it: the
    // link stays a file, and the listing is delivered.
    const { operations, stat } = setup([
      { filename: "slow-link", mode: LINK, longname: "lrwxrwxrwx 1 o o 0 Jan 1 00:00 slow-link -> /srv/app" },
    ]);
    stat.mockImplementation(() => {
      // Never calls back.
    });

    const listing = await operations.listRemoteDirectory(
      { hostname: "example.test", sftpRoot: "/" },
      "/"
    );

    expect(listing.entries[0]?.kind).toBe("file");
    expect(listing.entries[0]?.linked).toBe(true);
  });

  it("leaves the rest of a listing as it was", async () => {
    // The kind of a link is resolved; nothing else about an entry changes.
    const { operations } = setup([
      { filename: "app", mode: DIRECTORY, longname: "drwxr-xr-x 2 o o 40 Jan 1 00:00 app" },
      { filename: "notes.txt", mode: FILE, longname: "-rw-r--r-- 1 o o 12 Jan 1 00:00 notes.txt" },
      { filename: "z-link", mode: LINK, longname: "lrwxrwxrwx 1 o o 0 Jan 1 00:00 z-link -> /srv/notes.txt" },
    ]);

    const listing = await operations.listRemoteDirectory(
      { hostname: "example.test", sftpRoot: "/srv" },
      "/"
    );

    // The path is resolved against the host's SFTP root, as it always was.
    expect(listing.path).toBe("/");
    expect(listing.entries.map((entry) => entry.name)).toEqual(["app", "notes.txt", "z-link"]);
    expect(listing.entries.map((entry) => entry.kind)).toEqual(["directory", "file", "file"]);
    expect(listing.entries.map((entry) => entry.path)).toEqual([
      "/app",
      "/notes.txt",
      "/z-link",
    ]);
    expect(listing.entries.map((entry) => entry.linked)).toEqual([false, false, true]);
  });

  it("does not stat an entry that is not a link", async () => {
    const { operations, stat } = setup([
      { filename: "notes.txt", mode: FILE, longname: "-rw-r--r-- 1 o o 12 Jan 1 00:00 notes.txt" },
      { filename: "app", mode: DIRECTORY, longname: "drwxr-xr-x 2 o o 40 Jan 1 00:00 app" },
    ]);

    const listing = await operations.listRemoteDirectory(
      { hostname: "example.test", sftpRoot: "/" },
      "/"
    );

    expect(listing.entries.map((entry) => entry.kind).sort()).toEqual(["directory", "file"]);
    expect(stat).not.toHaveBeenCalled();
  });
});


/**
 * A small remote filesystem, modelled the way ssh2 behaves.
 *
 * "w" is OPEN_MODE.TRUNC | CREAT | WRITE, so opening a path for writing
 * truncates the file before a byte is written; "wx" adds O_EXCL, so the file
 * is created and an existing one is refused.
 */
function remoteFilesystem(
  options: {
    files?: Record<string, string>;
    modes?: Record<string, number>;
    links?: Record<string, string>;
    posixRename?: boolean;
    plainRenameReplaces?: boolean;
    failWrite?: boolean;
  } = {}
) {
  const files = new Map<string, string>(Object.entries(options.files ?? {}));
  const modes = new Map<string, number>(Object.entries(options.modes ?? {}));
  const links = new Map<string, string>(Object.entries(options.links ?? {}));
  const calls = {
    opened: [] as string[],
    renamed: [] as Array<[string, string]>,
    posixRenamed: [] as Array<[string, string]>,
    chmodded: [] as Array<[string, number]>,
    unlinked: [] as string[],
  };

  const resolve = (path: string): string => {
    let current = path;
    const seen = new Set<string>();
    while (links.has(current) && !seen.has(current)) {
      seen.add(current);
      current = links.get(current) as string;
    }
    return current;
  };

  const move = (from: string, to: string) => {
    files.set(to, files.get(from) ?? "");
    modes.set(to, modes.get(from) ?? 0o100644);
    files.delete(from);
    modes.delete(from);
  };

  const sftp = {
    _extensions: options.posixRename ? { "posix-rename@openssh.com": "1" } : {},

    realpath(
      path: string,
      callback: (error?: { code: number; message: string }, resolved?: string) => void
    ) {
      const target = resolve(path);
      if (!files.has(target) && !links.has(path)) {
        callback({ code: 2, message: "No such file" });
        return;
      }
      callback(undefined, target);
    },

    stat(
      path: string,
      callback: (error?: { code: number; message: string }, stats?: unknown) => void
    ) {
      const target = resolve(path);
      const content = files.get(target);
      if (content === undefined) {
        callback({ code: 2, message: "No such file" });
        return;
      }
      callback(undefined, { mode: modes.get(target) ?? 0o100644, size: content.length });
    },

    open(
      path: string,
      flags: string,
      callback: (error?: { code: number; message: string }, handle?: unknown) => void
    ) {
      calls.opened.push(path);
      if (flags.includes("x") && files.has(path)) {
        callback({ code: 4, message: "File exists" });
        return;
      }
      if (flags.includes("w")) {
        files.set(path, "");
        modes.set(path, 0o100644);
      }
      callback(undefined, { path });
    },

    write(
      handle: { path: string },
      buffer: Buffer,
      _offset: number,
      _length: number,
      _position: number,
      callback: (error?: { code: number; message: string }) => void
    ) {
      if (options.failWrite) {
        callback({ code: 4, message: "the connection dropped mid-write" });
        return;
      }
      files.set(handle.path, buffer.toString("utf8"));
      callback(undefined);
    },

    close(_handle: unknown, callback: (error?: unknown) => void) {
      callback(undefined);
    },

    chmod(path: string, mode: number, callback: (error?: unknown) => void) {
      calls.chmodded.push([path, mode]);
      modes.set(path, mode);
      callback(undefined);
    },

    rename(from: string, to: string, callback: (error?: { code: number; message: string }) => void) {
      calls.renamed.push([from, to]);
      if (files.has(to) && !options.plainRenameReplaces) {
        callback({ code: 4, message: "File exists" });
        return;
      }
      move(from, to);
      callback(undefined);
    },

    ext_openssh_rename(
      from: string,
      to: string,
      callback: (error?: { code: number; message: string }) => void
    ) {
      if (!options.posixRename) {
        // This is what ssh2 does when the server did not advertise the
        // extension: it refuses the request before it sends it.
        throw new Error("Server does not support this extended request");
      }
      calls.posixRenamed.push([from, to]);
      move(from, to);
      callback(undefined);
    },

    unlink(path: string, callback: (error?: unknown) => void) {
      calls.unlinked.push(path);
      files.delete(path);
      modes.delete(path);
      callback(undefined);
    },
  };

  const withSftp = async (...args: unknown[]) => {
    const operation = args.find((arg) => typeof arg === "function") as (
      context: unknown
    ) => unknown;
    return operation({ sftp, onTimeout: () => {}, resetDeadline: () => {} });
  };

  return { files, modes, links, calls, sftp, withSftp };
}

describe("uploading a remote file", () => {
  const CONTENTS = Buffer.from("the new report", "utf8").toString("base64");
  const host = { hostname: "example.test", sftpRoot: "/" };

  it("keeps the file it was replacing when the upload fails", async () => {
    // #186: the destination was opened for writing, so it was truncated
    // before the first byte was written, and a failed upload left an empty
    // file where the old one had been.
    const remote = remoteFilesystem({
      files: { "/srv/report.txt": "the old report" },
      failWrite: true,
    });
    const operations = createSftpOperations({ withSftp: remote.withSftp });

    await expect(
      operations.uploadRemoteFile(host, "/srv/report.txt", CONTENTS)
    ).rejects.toBeTruthy();

    expect(remote.files.get("/srv/report.txt")).toBe("the old report");
    // The temporary file is removed after the failure.
    expect([...remote.files.keys()]).toEqual(["/srv/report.txt"]);
  });

  it("replaces the destination with posix-rename where the server offers it", async () => {
    const remote = remoteFilesystem({
      files: { "/srv/report.txt": "the old report" },
      posixRename: true,
    });
    const operations = createSftpOperations({ withSftp: remote.withSftp });

    await operations.uploadRemoteFile(host, "/srv/report.txt", CONTENTS);

    expect(remote.files.get("/srv/report.txt")).toBe("the new report");
    expect(remote.calls.posixRenamed).toHaveLength(1);
    // A plain rename cannot replace an existing file on many servers.
    expect(remote.calls.renamed).toHaveLength(0);
  });

  it("keeps the permissions of the file it replaces", async () => {
    const remote = remoteFilesystem({
      files: { "/srv/report.txt": "the old report" },
      modes: { "/srv/report.txt": 0o100640 },
      posixRename: true,
    });
    const operations = createSftpOperations({ withSftp: remote.withSftp });

    await operations.uploadRemoteFile(host, "/srv/report.txt", CONTENTS);

    expect(remote.calls.chmodded[0]?.[1]).toBe(0o640);
    expect(remote.modes.get("/srv/report.txt")).toBe(0o640);
  });

  it("writes through a symbolic link instead of replacing it with a file", async () => {
    const remote = remoteFilesystem({
      files: { "/srv/real.txt": "the old report" },
      links: { "/srv/report.txt": "/srv/real.txt" },
      posixRename: true,
    });
    const operations = createSftpOperations({ withSftp: remote.withSftp });

    await operations.uploadRemoteFile(host, "/srv/report.txt", CONTENTS);

    // The link is still a link, and the file behind it holds the upload.
    expect(remote.links.get("/srv/report.txt")).toBe("/srv/real.txt");
    expect(remote.files.get("/srv/real.txt")).toBe("the new report");
  });

  it("says what happens when the server cannot replace an existing file", async () => {
    // A server without posix-rename whose plain rename refuses an existing
    // destination: the upload cannot be applied, and that is said out loud
    // rather than the old file being lost quietly.
    const remote = remoteFilesystem({ files: { "/srv/report.txt": "the old report" } });
    const operations = createSftpOperations({ withSftp: remote.withSftp });

    const failure = await operations
      .uploadRemoteFile(host, "/srv/report.txt", CONTENTS)
      .catch((error: unknown) => error);

    expect(String((failure as Error)?.message)).toContain("previous file is unchanged");
    expect(remote.files.get("/srv/report.txt")).toBe("the old report");
    expect([...remote.files.keys()]).toEqual(["/srv/report.txt"]);
  });
});
