import pytest

from app.config import settings


@pytest.fixture(autouse=True)
def _no_background_book_check(monkeypatch):
    """An upload starts a background check that calls NSE, prices and Gemini: tests call it directly."""
    monkeypatch.setattr(settings, "book_check_auto", False)
