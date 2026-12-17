"""Shared inline resources for the static site and Cloudflare policy staging."""
import base64
from html import escape
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / "site/pages"


def read_template(name):
    return (TEMPLATE / name).read_text(encoding="utf-8")


def metadata(template):
    path, title, description = {
        "home.html": (
            "/", "Squishy Software · Your browser, everywhere.",
            "Sync your history, bookmarks, and logins across devices. Give agents access on your terms.",
        ),
        "privacy.html": (
            "/privacy", "Squishy Privacy Policy · Useful Software Company",
            "What Squishy syncs, who can see your data and how to stop sharing it.",
        ),
    }[template]
    origin = "https://squishy.software"
    values = {
        "url": origin + path,
        "title": title,
        "social_title": "Squishy Browser · Your browser, everywhere." if path == "/" else title,
        "description": description,
        "image": origin + "/browser/squishy.png",
        "alt": ("Your browser, everywhere. Sync your history, bookmarks, and logins across devices. "
                "Pip floats among clouds in a synced browser window."),
    }
    html = read_template("metadata.html").strip()
    for key, value in values.items():
        html = html.replace("{{" + key + "}}", escape(value))
    return html


def page(template):
    mark = (ROOT / "browser/shell/public/mark.svg").read_bytes()
    favicon = "data:image/svg+xml;base64," + base64.b64encode(mark).decode()
    # Reuse the paths in each illustration's coordinate system without a nested viewport.
    paths = mark.decode().split(">", 1)[1].strip().removesuffix("</svg>")
    pip = f'<g id="pip">{paths}</g>'
    return (read_template(template)
            .replace("<!-- METADATA -->", metadata(template))
            .replace("/* SITE */", read_template("site.css"))
            .replace("<!-- HEADER -->", read_template("header.html"))
            .replace("<!-- FOOTER -->", read_template("footer.html"))
            .replace("<!-- PIP -->", pip)
            .replace("{{favicon}}", favicon))
