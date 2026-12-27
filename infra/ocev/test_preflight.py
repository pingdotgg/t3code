from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from preflight import GIB, listeners, resources, validate_release


class Preflight(unittest.TestCase):
    def test_capacity(self):
        self.assertEqual(resources(2*GIB, 8*GIB, 60*GIB, GIB, set()), [])
        self.assertEqual(len(resources(GIB-1, 8*GIB, 60*GIB, 3*GIB, {3773})), 3)

    def test_listeners(self):
        table = "header\n0: 00000000:0EBD 0:0 0A\n1: 0100007F:0016 0:0 01"
        self.assertEqual(list(listeners(table)), [3773])

    def test_platform_and_assets(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertTrue(validate_release(root, "x86_64"))
            (root / "client/assets").mkdir(parents=True)
            (root / "client/index.html").touch()
            (root / "node_modules").mkdir()
            for path in [root / "t3", root / "resource-monitor/linux-x64/t3-resource-monitor"]:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"\x7fELF\x02\x01" + bytes(12) + bytes([62, 0]))
                path.chmod(0o755)
            self.assertEqual(validate_release(root, "x86_64"), [])
            self.assertTrue(validate_release(root, "aarch64"))
            (root / "t3").write_bytes(b"MZ")
            self.assertTrue(validate_release(root, "x86_64"))

