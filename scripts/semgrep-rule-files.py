#!/usr/bin/env python3
"""Fetch selected YAML blobs from a pinned upstream tree without a checkout."""

import argparse
import io
import os
from pathlib import Path
import re
import subprocess
import tempfile

UPSTREAM = "https://github.com/semgrep/semgrep-rules.git"
YAML_PATH = re.compile(r"(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.ya?ml")
COMMIT = re.compile(r"[0-9a-f]{40}")


def load_files(pin, destination, requested, *, registry=False):
    if not COMMIT.fullmatch(pin):
        raise ValueError("an exact 40-character upstream commit is required")
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
               GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0", LC_ALL="C")
    with tempfile.TemporaryDirectory(prefix="semgrep-tree-") as temp:
        def git(*args, data=None, trace=False):
            result = subprocess.run(
                ["git", "-C", temp, "-c", "protocol.version=2", *args],
                input=data, capture_output=True,
                env={**env, "GIT_TRACE_PACKET": "1"} if trace else env, timeout=120,
            )
            if b"filtering not recognized by server" in result.stderr:
                raise ValueError("upstream did not honor the blob filter")
            if result.returncode:
                raise ValueError(f"Git {args[0]} failed (exit {result.returncode})")
            return result.stderr if trace else result.stdout

        git("init", "-q", "--bare")
        git("remote", "add", "origin", UPSTREAM)
        git("config", "remote.origin.promisor", "true")
        git("config", "remote.origin.partialclonefilter", "blob:none")
        advertised = git("ls-remote", "origin", "HEAD", trace=True)
        if not any(b"filter" in capabilities.split() for capabilities in
                   re.findall(rb"ls-remote< fetch=([^\r\n]*)", advertised)):
            raise ValueError("upstream does not advertise filtered Git fetches")
        git("fetch", "-q", "--no-tags", "--depth=1", "--filter=blob:none", "origin", pin)
        if git("rev-parse", "FETCH_HEAD").decode().strip() != pin:
            raise ValueError("upstream fetch did not resolve the requested commit")

        wanted = set(requested)
        paths = {}
        for row in git("ls-tree", "-r", "-z", pin).split(b"\0"):
            if not row:
                continue
            info, raw_path = row.split(b"\t", 1)
            mode, kind, oid = info.split()
            path = raw_path.decode("utf-8", "surrogateescape")
            if kind != b"blob" or mode not in (b"100644", b"100755") or not YAML_PATH.fullmatch(path):
                continue
            match = path.rsplit(".", 1)[0].casefold() if registry else path
            if match in wanted:
                paths[path] = oid
        if not registry and paths.keys() != wanted:
            missing = ", ".join(sorted(wanted - paths.keys()))
            raise ValueError(f"missing pinned regular YAML files: {missing}")
        if not paths:
            raise ValueError("no pinned YAML files matched")

        ids = sorted(set(paths.values()))
        requests = b"\n".join(ids) + b"\n"
        git("-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags",
            "--no-write-fetch-head", "--filter=blob:none", "--stdin", "origin", data=requests)
        stream = io.BytesIO(git("cat-file", "--batch", data=requests))
        blobs = {}
        for oid in ids:
            fields = stream.readline().split()
            if len(fields) != 3 or fields[:2] != [oid, b"blob"]:
                raise ValueError("a fetched rule object is missing or is not a blob")
            size = int(fields[2])
            data = stream.read(size)
            if len(data) != size or stream.read(1) != b"\n":
                raise ValueError("incomplete rule blob")
            blobs[oid] = data

        destination.mkdir()
        for path, oid in sorted(paths.items()):
            output = destination / path
            output.parent.mkdir(parents=True, exist_ok=True)
            with output.open("xb") as handle:
                handle.write(blobs[oid])
            print(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit")
    parser.add_argument("destination", type=Path)
    parser.add_argument("listing", type=Path)
    parser.add_argument("--registry-ids", action="store_true")
    args = parser.parse_args()
    rows = args.listing.read_text(encoding="utf-8").splitlines()
    if args.registry_ids:
        requested = [row.rsplit(".", 1)[0].replace(".", "/").casefold() for row in rows if row]
    else:
        fields = [row.split() for row in rows if row.strip() and not row.lstrip().startswith("#")]
        if any(len(row) != 2 or not YAML_PATH.fullmatch(row[1]) for row in fields):
            parser.error("expected registry-id and relative YAML path in each manifest row")
        requested = [row[1] for row in fields]
    try:
        load_files(args.commit, args.destination, requested, registry=args.registry_ids)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Could not prepare pinned Semgrep YAML: {error}\n")


if __name__ == "__main__":
    main()
