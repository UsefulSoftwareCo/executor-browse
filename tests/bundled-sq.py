"""Desktop packaging takes only the sq this checkout builds."""

from pathlib import Path
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "release/sq"))
from bundled import check


class BundledSq(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.binary = Path(directory.name) / "sq"

    def write(self, content, executable=True):
        self.binary.write_bytes(content)
        self.binary.chmod(stat.S_IRWXU if executable else stat.S_IRUSR | stat.S_IWUSR)

    def test_accepts_this_version(self):
        self.write(b"#!/bin/sh\necho sq 0.7.19\n")
        check(self.binary, "0.7.19")

    def test_refuses_an_older_or_newer_one(self):
        for version in ("0.7.8", "0.7.20"):
            self.write(f"#!/bin/sh\necho sq {version}\n".encode())
            with self.assertRaisesRegex(ValueError, f"is {version}.*sq 0.7.19"):
                check(self.binary, "0.7.19")

    def test_refuses_what_is_not_sq(self):
        for script in ("echo other 0.7.19", "echo", "exit 1"):
            self.write(f"#!/bin/sh\n{script}\n".encode())
            with self.assertRaises(ValueError):
                check(self.binary, "0.7.19")

    def test_reads_a_build_for_another_system(self):
        self.write(b"MZ\0\0sq\0" b"0.7.19\0", executable=False)
        check(self.binary, "0.7.19")
        self.write(b"MZ\0\0sq\0" b"0.7.8\0", executable=False)
        with self.assertRaisesRegex(ValueError, "another version.*sq 0.7.19"):
            check(self.binary, "0.7.19")


if __name__ == "__main__":
    unittest.main()
