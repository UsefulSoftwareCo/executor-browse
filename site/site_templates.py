"""Shared inline resources for the static site and Cloudflare policy staging."""
import base64
from html import escape
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / "site/pages"
HOME = "https://executor.sh/browse"


def read_template(name):
    return (TEMPLATE / name).read_text(encoding="utf-8")


def metadata(template):
    path, title, description = {
        "home.html": (
            "", "Executor Browse · Your browser, everywhere.",
            "Sync your history, bookmarks, and logins across devices. Give agents access on your terms.",
        ),
        "privacy.html": (
            "/privacy", "Executor Browse Privacy Policy · Useful Software Company",
            "What Executor Browse syncs, who can see your data and how to stop sharing it.",
        ),
    }[template]
    values = {
        "url": HOME + path,
        "title": title,
        "description": description,
        "image": "https://executor.sh/browse/preview.png",
        "alt": "Executor Browse · Your browser, everywhere. Sync your history, bookmarks, and logins across devices.",
    }
    html = read_template("metadata.html").strip()
    for key, value in values.items():
        html = html.replace("{{" + key + "}}", escape(value))
    return html


def page(template):
    mark = (ROOT / "browser/shell/public/mark.svg").read_bytes()
    favicon = "data:image/svg+xml;base64," + base64.b64encode(mark).decode()
    home = "" if template == "home.html" else HOME
    return (read_template(template)
            .replace("<!-- METADATA -->", metadata(template))
            .replace("/* SITE */", read_template("site.css"))
            .replace("<!-- HEADER -->", read_template("header.html"))
            .replace("<!-- FOOTER -->", read_template("footer.html"))
            .replace("{{home}}", home)
            .replace("{{top}}", home or "#top")
            .replace("{{privacy}}", HOME + "/privacy")
            .replace("{{favicon}}", favicon))
