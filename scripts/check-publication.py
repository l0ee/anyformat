#!/usr/bin/env python3
"""Check all deployment file bytes and reject incomplete scans.

This heuristic guard is not a complete secret scanner. Diagnostics use entry
numbers and categories, never file names, matched values or filesystem messages.
"""
import argparse
import errno
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys

PRIVATE_DIRS = {'.gemini', '.claude', '.codex', '.opencode', '.agent-private',
                'project-notes', 'private-agent-work'}
RULES = [
    ('local home path', re.compile(rb'/(?:home|Users)/[A-Za-z0-9_.-]+(?:/|\b)|[A-Za-z]:\\Users\\[A-Za-z0-9_.-]+')),
    ('private key', re.compile(rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----')),
    ('GitHub token', re.compile(rb'\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b')),
    ('API token', re.compile(rb'\b(?:AIza[A-Za-z0-9_-]{30,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,})\b')),
    ('AWS access key', re.compile(rb'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b')),
    ('credential in URL', re.compile(rb'https?://[^\s/:]+:[^\s/@]+@[A-Za-z0-9.-]+')),
]
# Exact reviewed fixtures: Emscripten's virtual HOME and an invalid-URL example.
SYNTHETIC = {
    ('local home path', b'/home/web_user'),
    ('credential in URL', b'https://user:pass@example.com'),
}


class ScanError(Exception):
    def __init__(self, operation, error=None):
        self.operation = operation
        self.code = errno.errorcode.get(error.errno, 'OS error') if error else None


def check_path(name, location, findings):
    parts = PurePosixPath(name).parts
    base = parts[-1] if parts else ''
    if (any(part in PRIVATE_DIRS for part in parts)
        or any(part.lower().startswith('audit-review-') for part in parts)
        or 'docs/superpowers/' in name
        or base == 'Audit Prompt'
        or (base.startswith('.env') and (base == '.env' or base.startswith('.env.'))
            and not (base == '.env.example' or base.endswith('.example')))
        or base.lower() in {'id_rsa', 'id_ed25519', 'credentials.json', 'token.json'}):
        findings.add((location, 'private path'))


def check_data(data, location, findings):
    for category, pattern in RULES:
        for match in pattern.finditer(data):
            if (category, match.group()) not in SYNTHETIC:
                line = data.count(b'\n', 0, match.start()) + 1
                findings.add((f'{location}:{line}', category))


def directory(root):
    root = Path(root)
    findings = set()
    try:
        mode = root.lstat().st_mode
    except OSError as error:
        raise ScanError('artifact root metadata lookup', error) from error
    if stat.S_ISLNK(mode):
        return {('artifact root', 'artifact symlink requires review')}
    if not stat.S_ISDIR(mode):
        raise ScanError('artifact root is not a directory')

    count = 0

    def walk(parent):
        nonlocal count
        try:
            # Unlike rglob, this must propagate every enumeration failure.
            with os.scandir(parent) as entries:
                children = sorted((Path(entry.path) for entry in entries), key=lambda child: child.name)
        except OSError as error:
            raise ScanError('directory enumeration', error) from error
        for child in children:
            count += 1
            location = f'artifact entry {count}'
            check_path(child.relative_to(root).as_posix(), location, findings)
            try:
                mode = child.lstat().st_mode
            except OSError as error:
                raise ScanError('artifact entry metadata lookup', error) from error
            if stat.S_ISLNK(mode):
                findings.add((location, 'artifact symlink requires review'))
            elif stat.S_ISDIR(mode):
                walk(child)
            elif stat.S_ISREG(mode):
                try:
                    data = child.read_bytes()
                except OSError as error:
                    raise ScanError('artifact file read', error) from error
                check_data(data, location, findings)
            else:
                findings.add((location, 'artifact special file requires review'))

    walk(root)
    return findings


def main():
    parser = argparse.ArgumentParser(prog='check-publication.py', description=__doc__)
    parser.add_argument('--directory', required=True)
    args = parser.parse_args()
    try:
        findings = directory(args.directory)
    except ScanError as error:
        detail = f' [{error.code}]' if error.code else ''
        print(f'Publication scan incomplete: {error.operation}{detail}; publication blocked.', file=sys.stderr)
        return 2
    except ValueError:
        print('Publication scan incomplete: invalid artifact path; publication blocked.', file=sys.stderr)
        return 2
    for location, category in sorted(findings):
        print(f'Publication blocked: {location} [{category}]', file=sys.stderr)
    return int(bool(findings))


if __name__ == '__main__':
    sys.exit(main())
