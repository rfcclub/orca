"""Validate packed and installed bundles against the independent vendored archives.

The release workflow separately establishes those archives' GitHub provenance.
npm may omit cross-package hard links even when tar extracts their bytes correctly.
Require regular files; account only for npm's executable permission on declared bins.
"""
import hashlib
import json
import pathlib
import posixpath
import re
import stat
import sys
import tarfile


def fingerprint(data, mode):
    return (len(data), hashlib.sha256(data).hexdigest(), mode & 0o777)


def manifest(archive):
    files = {}
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            path = pathlib.PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts or not path.parts or path.parts[0] != "package":
                raise ValueError(f"{archive}: invalid archive path {member.name}")
            if member.isdir():
                continue
            if not member.isfile():
                raise ValueError(f"{archive}: non-regular archive member {member.name}")
            name = str(path.relative_to("package"))
            if name in files:
                raise ValueError(f"{archive}: duplicate archive member {member.name}")
            files[name] = fingerprint(tar.extractfile(member).read(), member.mode)
    return files


def declared_bins(archive):
    with tarfile.open(archive, "r:gz") as tar:
        pkg = json.load(tar.extractfile("package/package.json"))
    bins = pkg.get("bin", {})
    values = [bins] if isinstance(bins, str) else bins.values()
    return {str(pathlib.PurePosixPath(value)) for value in values}


def installed_file(root, relative):
    path = root / relative
    if not path.is_file():
        raise ValueError(f"missing installed file: {relative}")
    if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
        raise ValueError(f"non-regular installed file: {relative}")
    return fingerprint(path.read_bytes(), stat.S_IMODE(path.stat().st_mode))


def compare(expected, actual, relative, where):
    if actual is None:
        raise ValueError(f"missing {where} file: {relative}")
    if actual[:2] != expected[:2]:
        raise ValueError(f"{where} content mismatch: {relative}")
    if actual[2] != expected[2]:
        raise ValueError(f"{where} mode mismatch: {relative} (expected {expected[2]:o}, got {actual[2]:o})")


def check(source, archive, installed):
    pkg = json.loads((source / "package.json").read_text())
    packed = manifest(archive)
    count = 0
    for name in pkg["bundledDependencies"]:
        spec = pkg["dependencies"][name]
        if not spec.startswith("file:vendor/"):
            raise ValueError(f"{name}: expected a vendored file dependency, got {spec}")
        relative = spec.removeprefix("file:")
        upstream = source / relative
        if packed.get(relative) != fingerprint(upstream.read_bytes(), 0o644):
            raise ValueError(f"embedded vendor mismatch: {relative}")
        if installed is not None:
            compare(packed[relative], installed_file(installed, relative), relative, "installed")
        files = manifest(upstream)
        for bin_path in declared_bins(upstream):
            size, digest, mode = files[bin_path]
            files[bin_path] = (size, digest, mode | 0o111)
        prefix = f"node_modules/{name}/"
        expected = {prefix + key: value for key, value in files.items()}
        extras = sorted(path for path in packed if path.startswith(prefix) and path not in expected)
        if extras:
            raise ValueError(f"unexpected packed bundle file: {extras[0]}")
        for path, receipt in expected.items():
            compare(receipt, packed.get(path), path, "packed")
            if installed is not None:
                compare(receipt, installed_file(installed, path), path, "installed")
        if installed is not None:
            extras = sorted(str(path.relative_to(installed)) for path in (installed / prefix).rglob("*")
                            if (path.is_file() or path.is_symlink()) and str(path.relative_to(installed)) not in expected)
            if extras:
                raise ValueError(f"unexpected installed bundle file: {extras[0]}")
        count += len(files)
        print(f"{name}: {len(files)} files match vendor paths, bytes and modes")
    print(f"Verified {count} bundled files in pack" + (" and fresh npm install" if installed else ""))
    required_docs = ("docs/lightweight-quickstart.md", "USAGE.md")
    for doc_path in required_docs:
        if doc_path not in packed:
            raise ValueError(f"missing packed doc: {doc_path}")
        if installed is not None:
            compare(packed[doc_path], installed_file(installed, doc_path), doc_path, "installed")
    adapters = ("adapters/claude-code/CLAUDE.md", "adapters/codex/AGENTS.md")
    with tarfile.open(archive, "r:gz") as tar:
        for adapter in adapters:
            if adapter not in packed:
                raise ValueError(f"missing packed adapter: {adapter}")
            adapter_text = tar.extractfile(f"package/{adapter}").read().decode("utf-8")
            refs = []
            for link, anchor in re.findall(r"\]\((\.\./\.\./[^)#]+)(?:#([^)]+))?\)", adapter_text):
                refs.append((link, posixpath.normpath(posixpath.join(posixpath.dirname(adapter), link)), anchor))
            for rel, anchor in re.findall(r"@gotako/orca/([A-Za-z0-9._/-]+)(?:#([A-Za-z0-9._-]+))?", adapter_text):
                refs.append((f"@gotako/orca/{rel}", posixpath.normpath(rel), anchor))
            for display, resolved, anchor in refs:
                if resolved not in packed:
                    raise ValueError(f"broken packed adapter link {display} -> {resolved}")
                if installed is not None:
                    installed_file(installed, resolved)
                if anchor:
                    target_text = tar.extractfile(f"package/{resolved}").read().decode("utf-8")
                    slugs = set()
                    for line in target_text.splitlines():
                        heading = re.match(r"^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$", line)
                        if heading:
                            slug = re.sub(r"[^\w\s-]", "", heading.group(1).lower()).strip()
                            slugs.add(re.sub(r"\s+", "-", slug))
                    if anchor.lower() not in slugs:
                        raise ValueError(f"broken packed adapter anchor {display}#{anchor}")
    print("Verified packed docs and adapter references")


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4):
        sys.exit("usage: check-packed-bundles.py SOURCE ORCA.tgz [INSTALLED_ORCA_ROOT]")
    try:
        check(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]),
              pathlib.Path(sys.argv[3]) if len(sys.argv) == 4 else None)
    except (ValueError, OSError, KeyError, tarfile.TarError) as exc:
        sys.exit(str(exc))
