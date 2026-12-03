#!/usr/bin/env python3
"""Check or regenerate the GameHub shared-engine SHA-256 manifest."""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "engine/SYNCED.sha256"
SHARED = (
    "assistance.py",
    "engine/__init__.py",
    "engine/coords.py",
    "engine/games/__init__.py",
    "engine/games/aeroplane/__init__.py",
    "engine/games/aeroplane/bot.py",
    "engine/games/aeroplane/board.py",
    "engine/games/aeroplane/rules.py",
    "engine/games/chess/__init__.py",
    "engine/games/chess/bot.py",
    "engine/games/chess/rules.py",
    "engine/games/common.py",
    "engine/games/doudizhu/__init__.py",
    "engine/games/doudizhu/bot.py",
    "engine/games/doudizhu/cards.py",
    "engine/games/gomoku.py",
    "engine/games/reversi/__init__.py",
    "engine/games/reversi/rules.py",
    "engine/games/uno/__init__.py",
    "engine/games/uno/bot.py",
    "engine/games/uno/cards.py",
    "engine/games/uno/rules.py",
    "engine/games/uno/README.md",
    "engine/games/uno/LICENSE.rlcard",
    "engine/match.py",
    "engine/rng.py",
    "engine/types.py",
    "modes.py",
    "web/shared/online.js",
)


def filesystem_hashes(root: Path, errors: list[str]) -> dict[str, str]:
    hashes = {}
    for relative in SHARED:
        path = root / relative
        try:
            hashes[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError as exc:
            errors.append(f"{path}: cannot hash: {exc}")
    return hashes


def manifest_hashes(root: Path, errors: list[str]) -> dict[str, str]:
    path = root / MANIFEST
    try:
        lines = path.read_text(encoding="ascii").splitlines()
    except (OSError, UnicodeError) as exc:
        errors.append(f"{path}: cannot read manifest: {exc}")
        return {}

    hashes = {}
    for number, line in enumerate(lines, 1):
        match = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
        if not match:
            errors.append(f"{path}:{number}: expected lowercase SHA-256, two spaces, and a path: {line!r}")
            continue
        digest, relative = match.groups()
        if relative not in SHARED:
            errors.append(f"{path}:{number}: unexpected path {relative!r}")
        elif relative in hashes:
            errors.append(f"{path}:{number}: duplicate path {relative!r}")
        else:
            hashes[relative] = digest
    for relative in SHARED:
        if relative not in hashes:
            errors.append(f"{path}: missing entry for {relative}")
    return hashes


def check(root: Path, errors: list[str]) -> tuple[dict[str, str], dict[str, str]]:
    recorded = manifest_hashes(root, errors)
    computed = filesystem_hashes(root, errors)
    for relative in SHARED:
        if relative in recorded and relative in computed and recorded[relative] != computed[relative]:
            errors.append(
                f"{root / relative}: SHA-256 mismatch: "
                f"manifest {recorded[relative]}, filesystem {computed[relative]}"
            )
    return recorded, computed


def write_manifest(path: Path, data: bytes) -> None:
    temporary = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if path.exists():
            temporary.chmod(path.stat().st_mode & 0o777)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--check", action="store_true", help="validate this copy against its manifest")
    modes.add_argument("--update", action="store_true", help="regenerate this copy's manifest")
    modes.add_argument("--compare", nargs=2, type=Path, metavar=("LEFT", "RIGHT"),
                       help="validate two plugin roots and compare their shared files")
    args = parser.parse_args()
    errors: list[str] = []
    if args.update:
        hashes = filesystem_hashes(ROOT, errors)
        if not errors:
            try:
                write_manifest(
                    ROOT / MANIFEST,
                    "".join(f"{hashes[relative]}  {relative}\n" for relative in SHARED).encode("ascii"),
                )
            except OSError as exc:
                errors.append(f"{ROOT / MANIFEST}: cannot write manifest: {exc}")
    elif args.compare:
        left, right = (path.expanduser().resolve() for path in args.compare)
        for name, a, b in zip(("manifest", "filesystem"), check(left, errors), check(right, errors)):
            for relative in SHARED:
                if relative in a and relative in b and a[relative] != b[relative]:
                    paths = (
                        f"{left / MANIFEST} and {right / MANIFEST} ({relative})"
                        if name == "manifest"
                        else f"{left / relative} and {right / relative}"
                    )
                    errors.append(f"{paths}: {name} hashes differ: {a[relative]} != {b[relative]}")
    else:
        check(ROOT, errors)

    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    if args.compare:
        print(f"{len(SHARED)} shared files match in {left} and {right}")
    else:
        print(f"{'Updated' if args.update else 'Verified'} {ROOT / MANIFEST} ({len(SHARED)} files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
