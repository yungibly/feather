"""Send follow-up actions to one warm Chromium page. No Python packages needed."""
import json
import subprocess
from pathlib import Path

here = Path(__file__).resolve().parent
command = ["node", here.parent / "bin" / "feather.js", "session"]


def ask(worker, **job):
    worker.stdin.write(json.dumps(job) + "\n")
    worker.stdin.flush()
    response = json.loads(worker.stdout.readline())
    if not response["ok"]:
        raise RuntimeError(response["error"])
    return response["results"]


with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as page:
    try:
        html = (here / "weather.html").read_text(encoding="utf-8")
        print(ask(page, html=html, actions=[{"snapshot": {}}])[0])
        results = ask(page, actions=[
            {"click": "#tomorrow"},
            {"evaluate": "document.querySelector('output').value"},
            {"screenshot": {"path": "tomorrow.png", "selector": "article"}},
        ])
        assert results[1] == "17°"
        print(results[2])
    finally:
        page.stdin.close()
    if page.wait() != 0:
        raise RuntimeError("Feather exited with a failure")
