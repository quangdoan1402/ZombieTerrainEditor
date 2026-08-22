"""Nominatim proxy, running as a Vercel function.

This lives on the frontend's own origin rather than on the solver for two
reasons. Safari's tracking prevention refuses the cross-origin call the page
would otherwise make to nominatim.openstreetmap.org -- which is exactly what
once made place search hang forever -- and a same-origin request sidesteps it.
And keeping it here means search still works while the solver machine is asleep.

Ported from api_geocode in server/app.py, which stays in place so a purely local
`python server/app.py` run needs nothing from Vercel.
"""
import json
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

# Nominatim's usage policy asks callers to identify themselves. A browser cannot
# set User-Agent, which is the other half of why this proxy exists.
GEOCODE_UA = "ZombieTerrainEditor/1.0 (Kenyon College research project)"
UPSTREAM = "https://nominatim.openstreetmap.org/search"

# Per-instance, not global: serverless gives no shared state, so this caches
# repeats served by the same warm instance and nothing more. The policy's rate
# limit is not enforceable here -- the identifying User-Agent above is the part
# that actually matters, and interactive search is far below one call a second.
_cache = {}
_last_call = 0.0


def lookup(query):
    global _last_call
    key = query.lower()
    if key in _cache:
        return _cache[key]

    url = UPSTREAM + "?" + urllib.parse.urlencode(
        {"format": "json", "limit": 5, "q": query}
    )
    req = urllib.request.Request(url, headers={"User-Agent": GEOCODE_UA})
    gap = 1.0 - (time.monotonic() - _last_call)
    if gap > 0:
        time.sleep(gap)
    with urllib.request.urlopen(req, timeout=20) as upstream:
        data = json.loads(upstream.read().decode("utf-8"))
    _last_call = time.monotonic()
    _cache[key] = data
    return data


class handler(BaseHTTPRequestHandler):
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        # Same-origin in normal use; harmless and useful when the editor is
        # opened from a different local port during development.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        params = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        query = (params.get("q", [""])[0] or "").strip()
        if not query:
            return self._send(200, [])
        try:
            return self._send(200, lookup(query))
        except Exception as e:
            return self._send(502, {"error": f"place lookup failed: {e}"})
