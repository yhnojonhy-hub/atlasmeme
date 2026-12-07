"""Contraprovas de integridade do bootstrap (independentes dos ensaios BPF)."""
import io
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import artifacts


class IntegrityTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.cache = Path(directory)
        self.enterContext(patch.object(artifacts, "CACHE", self.cache))
        self.fetch = self.enterContext(patch("urllib.request.urlopen"))
        self.name = next(iter(artifacts.PROGRAMS))
        self.info = artifacts.PROGRAMS[self.name]
        self.dest = self.cache / (self.name + ".so")
        # Mesmo magic e tamanho, outros bytes.
        self.wrong = b"\x7fELF" + bytes(self.info["size"] - 4)

    def test_bad_cache_is_rejected_by_bootstrap_and_ledger(self):
        self.dest.write_bytes(self.wrong)
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            artifacts.prepare(offline=False)
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            artifacts.read_program(self.name, self.info)
        self.fetch.assert_not_called()

    def test_bad_download_never_becomes_cache(self):
        self.fetch.return_value = io.BytesIO(self.wrong)
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            artifacts.prepare(offline=False)
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_missing_offline_never_fetches(self):
        with self.assertRaises(FileNotFoundError):
            artifacts.prepare(offline=True)
        self.fetch.assert_not_called()
