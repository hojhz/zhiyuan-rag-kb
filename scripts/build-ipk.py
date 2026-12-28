#!/usr/bin/env python3
"""Build an installable OpenWrt .ipk for luci-app-ragkb without the OpenWrt SDK.

The package is architecture "all": it only contains the LuCI view, the rpcd
helper and init/UCI files.  Runtime dependencies (python3, ca-bundle) are
declared in the control file and installed by opkg.

Outputs (relative to the rag-kb project root):
  dist/luci-app-ragkb_<ver>-<rel>_all.ipk      opkg install <file>
  openwrt/luci-app-ragkb.tar.gz                 manual install bundle (install.sh)

An .ipk is a gzip-compressed tar archive holding:
  ./debian-binary   "2.0\\n"
  ./control.tar.gz  control, conffiles, postinst, prerm
  ./data.tar.gz     payload files with explicit modes (0755 for scripts)
"""

from __future__ import annotations

import hashlib
import io
import os
import re
import sys
import tarfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent  # projects/rag-kb
PKG = ROOT / "openwrt" / "luci-app-ragkb"
DIST = ROOT / "dist"

# (source relative to PKG, destination relative to data root, mode, conffile)
PAYLOAD = [
    ("root/etc/config/ragkb", "etc/config/ragkb", 0o644, True),
    ("root/etc/init.d/ragkb", "etc/init.d/ragkb", 0o755, False),
    ("root/usr/libexec/rpcd/ragkb", "usr/libexec/rpcd/ragkb", 0o755, False),
    ("root/usr/libexec/ragkb-ctl.py", "usr/libexec/ragkb-ctl.py", 0o755, False),
    ("root/usr/share/luci/menu.d/luci-app-ragkb.json", "usr/share/luci/menu.d/luci-app-ragkb.json", 0o644, False),
    ("root/usr/share/rpcd/acl.d/luci-app-ragkb.json", "usr/share/rpcd/acl.d/luci-app-ragkb.json", 0o644, False),
    ("htdocs/luci-static/resources/view/ragkb/main.js", "www/luci-static/resources/view/ragkb/main.js", 0o644, False),
]

# Files copied into the manual-install tar.gz bundle.
TAR_BUNDLE = [
    "install.sh",
    "uninstall.sh",
    "Makefile",
    "README.md",
    "ipk/postinst",
    "ipk/prerm",
    "root",
    "htdocs",
    "tests/test-view.js",
    "tests/test-rpcd-shell.sh",
]


def read_makefile_version() -> tuple[str, str]:
    text = (PKG / "Makefile").read_text(encoding="utf-8")
    version = re.search(r"^PKG_VERSION:=(.+)$", text, re.M)
    release = re.search(r"^PKG_RELEASE:=(.+)$", text, re.M)
    if not version or not release:
        raise SystemExit("Cannot read PKG_VERSION / PKG_RELEASE from Makefile")
    return version.group(1).strip(), release.group(1).strip()


def tar_bytes(entries: list[tuple[str, bytes, int]], mtime: int) -> bytes:
    """Create an uncompressed tar in memory. entries: (name, data, mode)."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.GNU_FORMAT) as tf:
        for name, data, mode in entries:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = mode
            info.mtime = mtime
            info.uid = 0
            info.gid = 0
            info.uname = "root"
            info.gname = "root"
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def gz(data: bytes, mtime: int) -> bytes:
    import gzip

    # mtime=0 keeps archives reproducible; tar member mtimes carry the date.
    return gzip.compress(data, compresslevel=9, mtime=0)


def build_ipk(version: str, release: str) -> Path:
    mtime = int(os.environ.get("SOURCE_DATE_EPOCH", str(int(time.time()))))
    epoch = mtime

    data_entries: list[tuple[str, bytes, int]] = []
    conffiles: list[str] = []
    installed_bytes = 0
    manifest = []
    for src_rel, dest_rel, mode, is_conf in PAYLOAD:
        src = PKG / src_rel
        if not src.is_file():
            raise SystemExit(f"Missing payload file: {src}")
        raw = src.read_bytes()
        if b"\r\n" in raw and dest_rel.startswith(("etc/init.d/", "usr/libexec/")):
            raw = raw.replace(b"\r\n", b"\n")
        installed_bytes += len(raw)
        data_entries.append((f"./{dest_rel}", raw, mode))
        manifest.append((dest_rel, mode, len(raw)))
        if is_conf:
            conffiles.append(f"/{dest_rel}")

    data_tar = tar_bytes(data_entries, mtime)
    data_tar_gz = gz(data_tar, mtime)

    control_text = "\n".join(
        [
            "Package: luci-app-ragkb",
            f"Version: {version}-{release}",
            "Depends: libc, python3, ca-bundle",
            "Source: feeds/luci/applications/luci-app-ragkb",
            "SourceName: luci-app-ragkb",
            "License: MIT",
            "Section: luci",
            f"SourceDateEpoch: {epoch}",
            "Maintainer: hojhz <hojhz@users.noreply.github.com>",
            "Architecture: all",
            f"Installed-Size: {(installed_bytes + 1023) // 1024}",
            "Description: LuCI page for the Zhiyuan RAG knowledge base service: start/stop/restart, UCI settings, model and retrieval settings, logs, and an Open Web UI button.",
            "",
        ]
    )
    control_entries: list[tuple[str, bytes, int]] = [
        ("./control", control_text.encode("utf-8"), 0o644),
        ("./conffiles", ("\n".join(conffiles) + "\n").encode("utf-8"), 0o644),
    ]
    for script in ("postinst", "prerm"):
        p = PKG / "ipk" / script
        if not p.is_file():
            raise SystemExit(f"Missing package maintainer script: {p}")
        body = p.read_bytes().replace(b"\r\n", b"\n")
        control_entries.append((f"./{script}", body, 0o755))
    control_tar_gz = gz(tar_bytes(control_entries, mtime), mtime)

    outer_tar = tar_bytes(
        [
            ("./debian-binary", b"2.0\n", 0o644),
            ("./control.tar.gz", control_tar_gz, 0o644),
            ("./data.tar.gz", data_tar_gz, 0o644),
        ],
        mtime,
    )
    outer = gz(outer_tar, mtime)

    DIST.mkdir(parents=True, exist_ok=True)
    ipk = DIST / f"luci-app-ragkb_{version}-{release}_all.ipk"
    ipk.write_bytes(outer)

    # ---- self-verification: reopen the produced ipk -------------------------
    with tarfile.open(ipk, "r:gz") as tf:
        outer_names = tf.getnames()
        assert outer_names == ["./debian-binary", "./control.tar.gz", "./data.tar.gz"], outer_names
        assert tf.extractfile("./debian-binary").read() == b"2.0\n"
        control_check = tf.extractfile("./control.tar.gz").read()
        data_check = tf.extractfile("./data.tar.gz").read()
    with tarfile.open(fileobj=io.BytesIO(control_check), mode="r:gz") as tf:
        cnames = tf.getnames()
        ccontrol = tf.extractfile("./control").read().decode("utf-8")
        cmode_post = tf.getmember("./postinst").mode
        cmode_pre = tf.getmember("./prerm").mode
        assert "Package: luci-app-ragkb" in ccontrol and f"Version: {version}-{release}" in ccontrol
        assert cmode_post == 0o755 and cmode_pre == 0o755
        assert "./conffiles" in cnames
    with tarfile.open(fileobj=io.BytesIO(data_check), mode="r:gz") as tf:
        for dest_rel, mode, size in manifest:
            m = tf.getmember("./" + dest_rel)
            assert m.mode == mode, (dest_rel, oct(m.mode), oct(mode))
            assert m.size == size

    sha = hashlib.sha256(outer).hexdigest()
    print(f"ipk: {ipk}")
    print(f"  size: {len(outer)} bytes  sha256: {sha}")
    print(f"  installed-size: {installed_bytes} bytes, files: {len(manifest)}")
    print("  data files:")
    for dest_rel, mode, size in manifest:
        print(f"    {oct(mode)[2:].rjust(4, '0')} {size:>7}  /{dest_rel}")
    print("  control members:", ", ".join(cnames))
    return ipk


def build_tar_bundle() -> Path:
    """Refresh openwrt/luci-app-ragkb.tar.gz (manual install.sh bundle)."""
    out = ROOT / "openwrt" / "luci-app-ragkb.tar.gz"
    prefix = "luci-app-ragkb"
    with tarfile.open(out, "w:gz", format=tarfile.GNU_FORMAT) as tf:
        def add(path: Path, arcname: str) -> None:
            if path.is_dir():
                if path.name == "__pycache__":
                    return
                for child in sorted(path.iterdir()):
                    if child.name == "__pycache__":
                        continue
                    add(child, f"{arcname}/{child.name}")
            elif path.is_file():
                tf.add(path, arcname=arcname, recursive=False)

        for rel in TAR_BUNDLE:
            p = PKG / rel
            if not p.exists():
                continue
            add(p, f"{prefix}/{rel}")
    print(f"tar.gz: {out} ({out.stat().st_size} bytes)")
    return out


def main() -> int:
    version, release = read_makefile_version()
    build_ipk(version, release)
    build_tar_bundle()
    return 0


if __name__ == "__main__":
    sys.exit(main())
