"""Select the web resources shared by all native Squishy packages."""

import argparse
from html.parser import HTMLParser
from pathlib import Path
import re
import shutil
import stat


def checked(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if (
        not kind(info.st_mode)
        or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise ValueError(f"Unexpected link or file type at {path}")
    if not directory and not info.st_size:
        raise ValueError(f"Empty file at {path}")
    return path


class ShellIndex(HTMLParser):
    def __init__(self, path):
        super().__init__()
        self.scripts = []
        self.preloads = []
        self.styles = []
        self.feed(path.read_text(encoding="utf-8"))
        self.close()
        if not self.scripts or not self.styles:
            raise ValueError(f"Expected a production module and stylesheet in {path}")

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "script" and attributes.get("type") == "module":
            self.scripts.append(self.asset(attributes.get("src"), "js"))
        if tag == "link":
            relationships = (attributes.get("rel") or "").lower().split()
            if "modulepreload" in relationships:
                self.preloads.append(self.asset(attributes.get("href"), "js"))
            if "stylesheet" in relationships:
                self.styles.append(self.asset(attributes.get("href"), "css"))

    @staticmethod
    def asset(url, extension):
        if not url or not re.fullmatch(r"\./assets/[\w.-]+\." + extension, url, re.ASCII):
            raise ValueError(f"Expected a local production {extension} asset, got {url!r}")
        return url[2:]


def runtime_files(root):
    shell = checked(root / "browser/shell/dist", True)
    assets = checked(shell / "assets", True)
    for directory in (shell, assets):
        for path in directory.iterdir():
            if path == assets:
                continue
            checked(path)
            if path.suffix.lower() in (".exe", ".dll", ".cmd", ".bat", ".ps1", ".node"):
                raise ValueError(f"Unexpected executable in web bundle at {path}")

    index = ShellIndex(checked(shell / "index.html"))
    modules = (*index.scripts, *index.preloads)
    files = {
        f"shell/{name}": checked(shell / name)
        for name in ("index.html", "mark.svg", "licenses.md", *modules, *index.styles)
    }
    # Vite emits this SharedWorker beside its importing module. Its hashed
    # filename only appears in the compiled module, not the HTML entry point.
    for name in modules:
        source = (shell / name).read_bytes()
        for worker in re.findall(rb"""["'](reload-worker-[\w-]+\.js)["']""", source):
            name = worker.decode("ascii")
            files[f"shell/assets/{name}"] = checked(assets / name)
    return files


def stage(root, resources):
    files = runtime_files(root)
    path = resources / "shell"
    if path.is_symlink() or path.exists():
        raise ValueError(f"Staged app already contains {path}")
    for name, source in files.items():
        target = resources / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        target.chmod(0o644)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("resources", type=Path)
    options = parser.parse_args()
    try:
        stage(Path(__file__).resolve().parents[3], options.resources)
    except (OSError, ValueError) as error:
        parser.error(f"Rebuild the shell before packaging. {error}")
