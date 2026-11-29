"""
The two pages: "/" is the landing page, "/app" is the chat (the QR code points to "/").

Run:  python -m pytest
"""

from fastapi.testclient import TestClient

from server.main import app


def test_landing_page_and_chat_app_are_both_served():
    with TestClient(app) as client:
        landing, chat = client.get("/"), client.get("/app")
    assert landing.status_code == 200 and 'id="landing"' in landing.text
    assert chat.status_code == 200 and 'id="auth-form"' in chat.text


def test_installed_app_opens_the_chat_directly():
    with TestClient(app) as client:
        assert client.get("/manifest.webmanifest").json()["start_url"] == "/app"
