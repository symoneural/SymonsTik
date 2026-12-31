#!/usr/bin/env python3
"""Export encodings from the tiktoken fork (sdks/tiktoken) for the WebAssembly tokenizer.

Usage: gen_encodings.py OUT_DIR [ENCODING ...]

The fork stays the source of truth: its own tables supply each encoding's
pattern, special tokens and rank file, and its model table says which model
uses which encoding. Change them in the fork and rebuild.
"""

from __future__ import annotations

import json
import os
import struct
import subprocess
import sys
import types
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FORK = ROOT / "sdks" / "tiktoken"


def read_file(blobpath: str) -> bytes:
    """Stands in for the fork's downloader so the build needs no pip packages."""
    if "://" not in blobpath:
        return Path(blobpath).read_bytes()
    with urllib.request.urlopen(blobpath, timeout=120) as resp:
        return resp.read()


def load_fork() -> tuple[types.ModuleType, types.ModuleType]:
    if not (FORK / "tiktoken" / "load.py").is_file():
        sys.exit("sdks/tiktoken is empty. Run: git submodule update --init --depth 1")
    sys.path.insert(0, str(FORK))
    # The package imports its compiled Rust module and `regex` when loaded. Only
    # the pure-Python tables are needed here, so empty modules stand in for both.
    sys.modules.setdefault("tiktoken._tiktoken", types.ModuleType("tiktoken._tiktoken"))
    try:
        import regex  # noqa: F401
    except ImportError:
        sys.modules["regex"] = types.ModuleType("regex")
    import tiktoken.load as load
    import tiktoken.model as model
    import tiktoken_ext.openai_public as public

    load.read_file = read_file  # the fork's cache and hash check still run
    os.environ.setdefault("TIKTOKEN_CACHE_DIR", str(ROOT / ".cache" / "tiktoken"))
    return model, public


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    out_dir = Path(sys.argv[1])
    names = sys.argv[2:] or ["o200k_base"]
    model, public = load_fork()
    out_dir.mkdir(parents=True, exist_ok=True)

    encodings = {}
    for name in names:
        if name not in public.ENCODING_CONSTRUCTORS:
            sys.exit(f"The fork has no encoding named {name}.")
        spec = public.ENCODING_CONSTRUCTORS[name]()
        ranks = sorted(spec["mergeable_ranks"].items(), key=lambda item: item[1])
        blob = b"".join(struct.pack("<II", rank, len(token)) + token for token, rank in ranks)
        (out_dir / f"{name}.tikbin").write_bytes(blob)
        encodings[name] = {
            "file": f"{name}.tikbin",
            "pat_str": spec["pat_str"],
            "special_tokens": spec["special_tokens"],
            "tokens": len(ranks),
        }
        print(f"{name}: {len(ranks):,} tokens, {len(blob):,} bytes")

    commit = subprocess.run(
        ["git", "-C", str(FORK), "rev-parse", "--short", "HEAD"], capture_output=True, text=True
    ).stdout.strip()
    meta = {
        "fork_commit": commit,
        "encodings": encodings,
        "model_to_encoding": model.MODEL_TO_ENCODING,
        "model_prefix_to_encoding": model.MODEL_PREFIX_TO_ENCODING,
    }
    (out_dir / "encodings.json").write_text(json.dumps(meta, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
