"""
Static files: browsers must ask before reusing a saved copy, so phones never keep
showing an old app after an update. Asking costs only a "304 Not Modified".

Run:  python -m pytest
"""

from fastapi.testclient import TestClient

from server.main import app


def test_files_must_be_revalidated_and_unchanged_ones_cost_a_304():
    with TestClient(app) as client:
        first = client.get("/required/app.js")
        assert first.status_code == 200 and first.headers["cache-control"] == "no-cache"
        again = client.get("/required/app.js", headers={"If-None-Match": first.headers["etag"]})
        assert again.status_code == 304 and again.content == b""


def test_dashboard_page_is_revalidated_too():
    with TestClient(app) as client:
        assert client.get("/dashboard").headers["cache-control"] == "no-cache"
