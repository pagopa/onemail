#!/usr/bin/env python3
"""Copy (or with --check, verify) the Markdown state machine document into the source block of its interactive HTML version."""
import re
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[3] / "docs" / "graphs"
md_path = root / "onemail-email-status-state-machine.md"
html_path = root / "onemail-email-status-state-machine.html"

md = md_path.read_text().replace("</script", "<\\/script")
# Pre-commit strips trailing whitespace in .html files: turn Markdown hard breaks into backslash breaks.
md = re.sub(r" {2,}$", "\\\\", md, flags=re.M)
md = re.sub(r"[ \t]+$", "", md, flags=re.M)
html = html_path.read_text()
pattern = r'(<script type="text/markdown" id="src">)[\s\S]*?(</script>)'
if len(re.findall(pattern, html)) != 1:
    sys.exit("Source block not found exactly once in the HTML file")

updated = re.sub(pattern, lambda m: m.group(1) + md + m.group(2), html, count=1)
if updated == html:
    print("HTML already in sync")
elif "--check" in sys.argv:
    sys.exit("HTML out of sync with the Markdown document")
else:
    html_path.write_text(updated)
    print("HTML updated")
