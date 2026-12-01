#!/usr/bin/env python3
"""Build the importable MeiloX source from a reproducible bundle."""

import json
import subprocess
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parent
subprocess.run(["node", "build.mjs"], cwd=root, check=True)
manifest = json.loads((root / "manifest.json").read_text())
assert manifest["version"] == json.loads((root / "package.json").read_text())["version"]
files = {}
for name in ("manifest.json", "index.js", "LICENSE", "NOTICE"):
    data = (root / name).read_bytes()
    if len(data) > (256 if name == "index.js" else 64) * 1024:
        raise ValueError(f"{name} exceeds the MeiloX package limit")
    files[name] = data
target = root / "kugou.meisource"
with ZipFile(target, "w") as package:
    for name, data in files.items():
        entry = ZipInfo(name, (2026, 12, 2, 0, 0, 0))
        entry.compress_type = ZIP_DEFLATED
        entry.external_attr = 0o100644 << 16
        package.writestr(entry, data)
print(target)
