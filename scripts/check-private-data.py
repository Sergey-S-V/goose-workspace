"""Scan publishable files and reachable Git history without printing secret values."""

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path


RULES = {
    "api-token": rb"\b(?:sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b",
    "private-key": rb"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----",
    "url-credentials": rb"https?://[^\s/:@]{2,}:[^\s/@]{8,}@",
    "personal-home": rb"[A-Za-z]:[\\/]Users[\\/](?!Public\b|Default\b|runneradmin\b)[^\s\"'<>/\\]+",
}
PATTERNS = {name: re.compile(pattern) for name, pattern in RULES.items()}
ALLOWLIST = json.loads(Path(__file__).with_name("privacy-fixtures.json").read_text(encoding="utf-8"))


def git(*args):
    return subprocess.check_output(["git", *args])


def scan(data, location, findings):
    if b"\0" in data:
        return
    for name, pattern in PATTERNS.items():
        for match in pattern.finditer(data):
            path = location.split(":", 2)[2] if location.startswith("history:") else location
            digest = hashlib.sha256(match.group().replace(b"\r\n", b"\n")).hexdigest()
            if [path, name, digest] in ALLOWLIST["fixtures"]:
                continue
            findings.append({"location": location, "line": data.count(b"\n", 0, match.start()) + 1, "rule": name})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--history", action="store_true", help="Also scan all reachable historical Git blobs")
    args = parser.parse_args()
    root = Path(git("rev-parse", "--show-toplevel").decode().strip())
    findings = []
    candidates = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split(b"\0")
    for raw in sorted(set(candidates)):
        if raw:
            relative = raw.decode("utf-8")
            file = root / relative
            if file.is_file():
                scan(file.read_bytes(), relative, findings)
    if args.history:
        objects = git("rev-list", "--objects", "--all").splitlines()
        batch = subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            for entry in objects:
                oid, _, path = entry.partition(b" ")
                batch.stdin.write(oid + b"\n")
                batch.stdin.flush()
                header = batch.stdout.readline().split()
                size = int(header[2])
                data = batch.stdout.read(size)
                batch.stdout.read(1)
                if header[1] == b"blob":
                    scan(data, "history:" + oid.decode() + ":" + path.decode("utf-8", errors="replace"), findings)
        finally:
            batch.stdin.close()
            batch.wait()
    print(json.dumps({"findings": findings, "count": len(findings)}, ensure_ascii=True, indent=2))
    return bool(findings)


if __name__ == "__main__":
    raise SystemExit(main())
