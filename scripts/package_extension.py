"""Build a verified extension ZIP from an explicit public-file allowlist."""

import hashlib
import json
from pathlib import Path
import re
import zipfile

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "extension"
PUBLIC_FILES = (
    "background.js",
    "content.js",
    "course_navigation.js",
    "course_navigation_background.js",
    "course_policy.js",
    "course_preferences.js",
    "manifest.json",
    "playback.js",
    "playback_control.js",
    "question_policy.js",
    "question_text.js",
    "video_context.js",
    "video_quiz.js",
)
PACKAGE_NOTICES = ("THIRD_PARTY_NOTICES.md",)


CORE_VERSION = re.compile(r"^// @version\s+(\S+)\s*$", re.MULTILINE)
CORE_CONSTANT = re.compile(r"^\s*const SCRIPT_VERSION = '([^']+)'", re.MULTILINE)


def verify_core_versions(extension):
    """The UserScript banner and the in-page constant are synced by hand."""
    playback = Path(extension) / "playback.js"
    if not playback.exists():
        raise FileNotFoundError(
            f"playback.js not found at {playback}. Ensure all extension files "
            f"are present before packaging."
        )
    text = playback.read_text(encoding="utf-8")
    metadata = CORE_VERSION.search(text)
    constant = CORE_CONSTANT.search(text)
    if metadata is None or constant is None:
        raise ValueError("playback.js core version markers missing")
    if metadata.group(1) != constant.group(1):
        raise ValueError(
            f"playback.js @version {metadata.group(1)} differs from "
            f"SCRIPT_VERSION {constant.group(1)}"
        )


def main():
    manifest = json.loads((EXTENSION / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    if not re.fullmatch(r"\d+(?:\.\d+){1,3}", version):
        raise ValueError("Unexpected extension version")
    verify_core_versions(EXTENSION)
    referenced = {manifest["background"]["service_worker"], "manifest.json"}
    for entry in manifest["content_scripts"]:
        referenced.update(entry["js"])
    for filename in PUBLIC_FILES:
        if filename.endswith(".js"):
            text = (EXTENSION / filename).read_text(encoding="utf-8")
            referenced.update(re.findall(r'importScripts\("([^"]+)"\)', text))
    if referenced != set(PUBLIC_FILES):
        raise ValueError("Manifest/imported scripts differ from the public-file allowlist")
    payload = {name: (EXTENSION / name).read_bytes() for name in PUBLIC_FILES}
    payload.update({name: (ROOT / name).read_bytes() for name in PACKAGE_NOTICES})
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in payload.items()}
    destination = ROOT / "dist"
    destination.mkdir(exist_ok=True)
    archive_path = destination / f"AFKClass-{version}.zip"
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in payload.items():
            # Stable metadata makes unchanged sources produce the same ZIP.
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)
    with zipfile.ZipFile(archive_path) as archive:
        if set(archive.namelist()) != set(payload) or archive.testzip() is not None:
            raise ValueError("Archive verification failed")
        for name, expected in hashes.items():
            if hashlib.sha256(archive.read(name)).hexdigest() != expected:
                raise ValueError(f"Archive content hash mismatch: {name}")
    report = {
        "version": version,
        "files": len(payload),
        "sha256": hashlib.sha256(archive_path.read_bytes()).hexdigest(),
        "file_hashes": hashes,
    }
    archive_path.with_suffix(".sha256.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8"
    )
    print(f"Archive: {archive_path}")
    print(f"Files: {len(payload)}")
    print(f"SHA-256: {report['sha256']}")


if __name__ == "__main__":
    main()
