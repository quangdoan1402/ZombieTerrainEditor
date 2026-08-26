"""Overpass proxy, running as a Vercel function.

Terrain comes from OpenStreetMap's tags rather than from basemap pixel colours,
so auto-fill queries Overpass. This lives on the frontend's own origin for the
same reason api/geocode.py does: Overpass sends permissive CORS, but so did
Nominatim, and Safari's tracking prevention refused that anyway. Same-origin is
what actually survives. It also lets us send an identifying User-Agent, which a
browser cannot set.

The page sends the Overpass QL it built and this forwards it verbatim. The
destination is fixed, so the query text selects data, never a host.

Mirrors the Flask route in server/app.py, which stays so a purely local run needs
nothing from Vercel.
"""
import json
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

OVERPASS_URL = "https://overpass-api.de/api/interpreter"
OVERPASS_UA = "ZombieTerrainEditor/1.0 (Kenyon College research project)"
MAX_QUERY = 20000        # a bbox query is a few hundred bytes


class handler(BaseHTTPRequestHandler):
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, {})

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return self._send(400, {"error": "empty query"})
        if length > MAX_QUERY:
            return self._send(413, {"error": "query too large"})

        query = self.rfile.read(length).decode("utf-8").strip()
        if not query:
            return self._send(400, {"error": "empty query"})

        data = urllib.parse.urlencode({"data": query}).encode("utf-8")
        req = urllib.request.Request(
            OVERPASS_URL, data=data, headers={"User-Agent": OVERPASS_UA}
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as upstream:
                return self._send(200, json.loads(upstream.read().decode("utf-8")))
        except Exception as e:
            return self._send(502, {"error": f"map data lookup failed: {e}"})
