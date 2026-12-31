"""Guardrail tests. They use stub BitBake commands, so no Yocto checkout is needed."""
import os
import subprocess
import threading
import time

import pytest

from symonstik.tokens import clip, count
from symonstik.tools import Toolbox

STUBS = {
    "bitbake-layers": 'if [ "$1" = show-layers ]; then printf "layer  path  priority\\n=====\\ncore  %s  5\\nmine  %s  $ROW\\n" "$CORE" "$MINE"; fi',
    "bitbake-getvar": 'echo "$BUILDDIR/tmp"',
    "bitbake": 'env > "$BUILDDIR/env.txt"; echo "ERROR: Logfile of failure stored in: $BUILDDIR/log.txt"; [ -e "$MINE/fixed" ]',
}


@pytest.fixture
def make(tmp_path, monkeypatch):
    bin_dir, build, core, mine = (tmp_path / n for n in ("bin", "build", "core", "mine"))
    for d in (bin_dir, build, core, mine / "conf"):
        d.mkdir(parents=True)
    (mine / "conf/layer.conf").write_text("x = 1\n")
    (core / "a.bb").write_text("core recipe\n")
    (tmp_path / "secret").write_text("nope\n")
    (build / "log.txt").write_text("the real error\n")
    for name, body in STUBS.items():
        (bin_dir / name).write_text(f"#!/bin/sh\n{body}\n")
        (bin_dir / name).chmod(0o755)
    for k, v in {"PATH": f"{bin_dir}:{os.environ['PATH']}", "BUILDDIR": build, "CORE": core, "MINE": mine,
                 "ROW": "6", "ANTHROPIC_API_KEY": "key-a", "OPENAI_API_KEY": "key-o"}.items():
        monkeypatch.setenv(k, str(v))

    def build_box(answer=(True, ""), auto=False, extra=()):
        asked = []
        box = Toolbox([str(mine), *extra], lambda *_: None, lambda r: (asked.append(r), answer)[1], auto)
        box.start("hello")
        tools = {f.__name__: f for f in box.functions()}
        return box, tools, asked

    build_box.root = tmp_path
    return build_box


@pytest.mark.parametrize("row", ["6", "1        core", "None   "])
def test_reads_old_and_new_show_layers_output(make, monkeypatch, row):
    monkeypatch.setenv("ROW", row)  # Scarthgap prints a priority; newer releases print version and dependencies
    box, _, _ = make()
    assert [p.name for p in box.layers] == ["core", "mine"]


def test_reads_stay_inside(make):
    _, tools, _ = make()
    assert "core recipe" in tools["read_file"](path=str(make.root / "core/a.bb"))
    assert "outside" in tools["read_file"](path=str(make.root / "secret"))
    (make.root / "mine/link").symlink_to(make.root / "secret")
    assert "outside" in tools["read_file"](path=str(make.root / "mine/link"))
    assert "outside" in tools["search"](pattern="nope", path="../secret")


def test_edits_stay_in_layer(make):
    _, tools, asked = make()
    edit = tools["edit_file"]
    assert "outside" in edit(path=str(make.root / "core/a.bb"), old_text="core", new_text="x", reason="r")
    assert ".git" in edit(path=str(make.root / "mine/.git/hooks/x"), old_text="", new_text="x", reason="r")
    assert not asked
    assert "Saved" in edit(path=str(make.root / "mine/new/b.bb"), old_text="", new_text="hi", reason="r")
    assert len(asked) == 1


def test_several_layers_can_be_editable(make):
    core = make.root / "core"
    (core / "conf").mkdir()
    (core / "conf/layer.conf").write_text("")
    _, tools, _ = make(extra=[str(core)])
    edit = tools["edit_file"]
    assert "Saved" in edit(path=str(core / "a.bb"), old_text="core", new_text="x", reason="r")
    assert "Saved" in edit(path=str(make.root / "mine/c.bb"), old_text="", new_text="x", reason="r")
    assert "outside" in edit(path=str(make.root / "secret"), old_text="nope", new_text="x", reason="r")


def test_rejected_edit_changes_nothing(make):
    _, tools, asked = make(answer=(False, "The user rejected this. wrong file"))
    conf = make.root / "mine/conf/layer.conf"
    assert "wrong file" in tools["edit_file"](path=str(conf), old_text="1", new_text="2", reason="r")
    assert conf.read_text() == "x = 1\n" and len(asked) == 1


def test_verdict_follows_bitbake(make):
    box, tools, _ = make()
    assert "the real error" in tools["bitbake"](recipe="hello")
    assert box.verified is False
    tools["edit_file"](path=str(make.root / "mine/fixed"), old_text="", new_text="", reason="r")
    assert box.verified is None
    tools["bitbake"](recipe="hello", task="compile")
    assert box.verified is None  # one task is not a full build
    tools["bitbake"](recipe="hello")
    assert box.verified is True


def test_no_option_injection_or_key_leak(make):
    _, tools, _ = make()
    assert "invalid" in tools["bitbake"](recipe="--ui=x")
    assert "invalid" in tools["get_variable"](recipe="hello", variable="-x")
    tools["bitbake"](recipe="hello")
    assert "key-" not in (make.root / "build/env.txt").read_text()


def test_cleansstate_always_asks(make):
    _, tools, asked = make(answer=(False, "no"))
    assert "Error" in tools["bitbake"](recipe="hello", task="cleansstate")
    assert asked


def test_auto_needs_clean_git(make):
    with pytest.raises(SystemExit):
        make(auto=True)
    subprocess.run("git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm x",
                   shell=True, cwd=make.root / "mine", check=True)
    _, tools, asked = make(auto=True)
    tools["edit_file"](path=str(make.root / "mine/fixed"), old_text="", new_text="", reason="r")
    assert not asked and (make.root / "mine/fixed").exists()


def test_stop_ends_a_build_that_ignores_the_first_interrupt(make):
    box, tools, _ = make()
    stub = make.root / "bin/bitbake"
    stub.write_text("#!/usr/bin/env python3\nimport signal, sys, time\nn = 0\n"
                    "def h(*_):\n    global n\n    n += 1\n    if n == 2: sys.exit(1)\n"
                    "signal.signal(signal.SIGINT, h)\nwhile True: time.sleep(0.1)\n")
    threading.Timer(1, box.stop).start()
    start = time.monotonic()
    assert "exit code: 1" in tools["bitbake"](recipe="hello")
    assert time.monotonic() - start < 20
    assert "Stopped" in tools["bitbake"](recipe="hello")


def test_clip_keeps_both_ends():
    text = "START " + "word " * 50_000 + " END"
    short = clip(text, 1_000)
    assert short.startswith("START") and short.endswith("END") and count(short) < 1_100
    assert clip("small", 1_000) == "small"
