"""Reuse the shell mark as the extension's background and separately animated #face."""
from pathlib import Path
import sys
import xml.etree.ElementTree as ET


def generate(mark):
    ET.register_namespace("", "http://www.w3.org/2000/svg")
    svg = ET.parse(mark).getroot()
    svg.set("viewBox", "0 0 165 125")
    defs, body, awake = svg
    transform = "translate(17.7 -2.3) scale(2.7)"
    body.set("transform", transform)
    svg.remove(awake)
    face = ET.SubElement(defs, "g", id="face", transform=transform, fill=awake.get("fill"), stroke="none")
    face.append(ET.fromstring("""
        <g style="display: var(--sleep, none)">
          <path d="M14.8 26q1.8 2 3.6 0m11.2 0q1.8 2 3.6 0" fill="none"
                stroke="#291519" stroke-width="1.3" stroke-linecap="round"/>
          <ellipse cx="24" cy="29.5" rx="1.35" ry="1.15"/>
        </g>"""))
    awake.set("style", "display: var(--awake, inline)")
    awake.find("./*[@id='pip-smile']").set("style", "display: var(--smile, inline)")
    awake.append(ET.fromstring("""
        <path style="display: var(--frown, none)" d="M21.9 30.3Q24 27.2 26.1 30.3"
              fill="none" stroke="#291519" stroke-width="1.3" stroke-linecap="round"/>"""))
    face.append(awake)
    ET.indent(svg)
    return ET.tostring(svg, encoding="unicode") + "\n"


if __name__ == "__main__":
    Path(sys.argv[2]).write_text(generate(sys.argv[1]))
