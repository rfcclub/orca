"""Release verifier contract: independently inspect the vendor tarball, pack and install."""
import io
import json
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest

CHECK = pathlib.Path(__file__).with_name("check-packed-bundles.py").resolve()


def archive(path, entries):
    with tarfile.open(path, "w:gz") as tar:
        for name, value, mode in entries:
            item = tarfile.TarInfo(name)
            item.mode = mode
            if isinstance(value, str):
                item.type = tarfile.LNKTYPE
                item.linkname = value
                tar.addfile(item)
            else:
                item.size = len(value)
                tar.addfile(item, io.BytesIO(value))


class PackedBundles(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.vendor = self.root / "vendor"
        self.vendor.mkdir()
        self.pkg = "bundle-test"
        self.prefix = "package/node_modules/" + self.pkg + "/"
        self.files = {
            "package.json": (json.dumps({"name": self.pkg, "bin": {"bundle-test": "cli.js"}}).encode(), 0o644),
            "LICENSE": (b"example license\n", 0o644),
            "cli.js": (b"#!/usr/bin/env node\n", 0o644),
            "helper": (b"helper\n", 0o755),
        }
        self.tgz = self.vendor / "bundle-test.tgz"
        archive(self.tgz, [("package/" + k, *v) for k, v in self.files.items()])
        (self.root / "package.json").write_text(json.dumps({
            "bundledDependencies": [self.pkg],
            "dependencies": {self.pkg: "file:vendor/bundle-test.tgz"},
        }))
        self.pack = self.root / "packed.tgz"
        self.install = self.root / "installed"
        self.installed_bundle = self.install / "node_modules" / self.pkg
        self.installed_bundle.mkdir(parents=True)
        self.entries = [(self.prefix + k, data, mode | (0o111 if k == "cli.js" else 0))
                        for k, (data, mode) in self.files.items()]
        self.entries += [
            ("package/vendor/bundle-test.tgz", self.tgz.read_bytes(), 0o644),
            ("package/docs/lightweight-quickstart.md", b"# Lightweight quick start\n", 0o644),
            ("package/USAGE.md", b"## Lightweight spec source\n", 0o644),
            ("package/adapters/claude-code/CLAUDE.md",
             b"`@gotako/orca/docs/lightweight-quickstart.md` `@gotako/orca/USAGE.md#lightweight-spec-source`\n", 0o644),
            ("package/adapters/codex/AGENTS.md",
             b"`@gotako/orca/docs/lightweight-quickstart.md` `@gotako/orca/USAGE.md#lightweight-spec-source`\n", 0o644),
        ]
        for name, data, mode in self.entries:
            path = self.install / name.removeprefix("package/")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            path.chmod(mode)

    def check(self, entries=None):
        archive(self.pack, self.entries if entries is None else entries)
        return subprocess.run([sys.executable, str(CHECK), str(self.root), str(self.pack), str(self.install)],
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def reject(self, text, entries=None):
        result = self.check(entries)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(text, result.stdout)

    def test_valid_pack_and_fresh_install(self):
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_cross_package_hardlink_rejected_despite_equal_content(self):
        entries = [(p, "package/other-LICENSE" if p.endswith("/LICENSE") else data, mode)
                   for p, data, mode in self.entries]
        entries.insert(0, ("package/other-LICENSE", self.files["LICENSE"][0], 0o644))
        self.reject("non-regular archive member", entries)

    def test_missing_licenses_after_npm_install(self):
        (self.installed_bundle / "LICENSE").unlink()
        self.reject("missing installed file")

    def test_corrupted_same_size_install(self):
        (self.installed_bundle / "LICENSE").write_bytes(b"x" * len(self.files["LICENSE"][0]))
        self.reject("installed content mismatch")

    def test_executable_lost(self):
        (self.installed_bundle / "helper").chmod(0o644)
        self.reject("installed mode mismatch")

    def test_missing_packed_file(self):
        self.reject("missing packed file", [row for row in self.entries if not row[0].endswith("/LICENSE")])

    def test_packed_content_cannot_be_replaced(self):
        entries = [(p, b"x" * len(data) if p.endswith("/LICENSE") else data, mode)
                   for p, data, mode in self.entries]
        self.reject("packed content mismatch", entries)

    def test_packed_executable_cannot_lose_permissions(self):
        entries = [(p, data, 0o644 if p.endswith("/helper") else mode)
                   for p, data, mode in self.entries]
        self.reject("packed mode mismatch", entries)

    def test_unexpected_installed_bundle_file_is_rejected(self):
        (self.installed_bundle / "unexpected").write_text("surplus")
        self.reject("unexpected installed bundle file")

    def test_unexpected_packed_bundle_file_is_rejected(self):
        self.reject("unexpected packed bundle file", [*self.entries,
                    (self.prefix + "unexpected", b"surplus", 0o644)])

    def test_wrong_embedded_vendor(self):
        entries = [(p, b"wrong" if p.endswith(".tgz") else data, mode) for p, data, mode in self.entries]
        self.reject("embedded vendor mismatch", entries)

    def test_missing_packed_doc(self):
        entries = [row for row in self.entries if row[0] != "package/docs/lightweight-quickstart.md"]
        self.reject("missing packed doc: docs/lightweight-quickstart.md", entries)

    def test_missing_installed_doc(self):
        (self.install / "docs/lightweight-quickstart.md").unlink()
        self.reject("missing installed file: docs/lightweight-quickstart.md")

    def test_broken_adapter_link(self):
        entries = [(p, b"`@gotako/orca/docs/missing.md`\n" if p.endswith("/CLAUDE.md") else data, mode)
                   for p, data, mode in self.entries]
        self.reject("broken packed adapter link", entries)

    def test_broken_adapter_anchor(self):
        entries = [(p, b"`@gotako/orca/USAGE.md#missing-anchor`\n" if p.endswith("/AGENTS.md") else data, mode)
                   for p, data, mode in self.entries]
        self.reject("broken packed adapter anchor", entries)


if __name__ == "__main__":
    unittest.main()
