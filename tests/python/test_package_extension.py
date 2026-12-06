import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
TEMP_ROOT = ROOT / ".tmp"


def load_module():
    spec = importlib.util.spec_from_file_location(
        "package_extension_under_test", ROOT / "scripts" / "package_extension.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def playback(version="1.9.8", constant="1.9.8"):
    return (
        "// ==UserScript==\n"
        "// @name         test\n"
        f"// @version      {version}\n"
        "// ==/UserScript==\n"
        "\n"
        f"  const SCRIPT_VERSION = '{constant}'\n"
    )


class CoreVersionTests(unittest.TestCase):
    def setUp(self):
        TEMP_ROOT.mkdir(exist_ok=True)
        temporary = tempfile.TemporaryDirectory(
            prefix="package-extension-tests-", dir=TEMP_ROOT
        )
        self.addCleanup(temporary.cleanup)
        self.extension = Path(temporary.name) / "extension"
        self.extension.mkdir()
        self.module = load_module()

    def write(self, text):
        (self.extension / "playback.js").write_text(text, encoding="utf-8")

    def test_matching_core_versions_pass(self):
        self.write(playback())
        self.module.verify_core_versions(self.extension)

    def test_metadata_and_constant_must_agree(self):
        self.write(playback(version="1.9.9", constant="1.9.8"))
        with self.assertRaisesRegex(ValueError, "1.9.9.*1.9.8"):
            self.module.verify_core_versions(self.extension)

    def test_missing_markers_are_refused(self):
        for text in ("", "// @version 1.9.8\n", "const SCRIPT_VERSION = '1.9.8'\n"):
            with self.subTest(text=text):
                self.write(text)
                with self.assertRaisesRegex(ValueError, "markers missing"):
                    self.module.verify_core_versions(self.extension)

    def test_repository_extension_is_consistent(self):
        self.module.verify_core_versions(ROOT / "extension")
