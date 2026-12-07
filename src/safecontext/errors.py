"""Errors shared by every source's sync."""
from __future__ import annotations


class SourceError(Exception):
    pass


class TransientError(SourceError):
    """Network or server trouble that outlasted retries. Safe to try again later."""


class NeedsPermission(SourceError):
    """A macOS permission (Full Disk Access, Calendars, Contacts...) or a file
    the source reads is missing. The user has to act; retrying won't help."""

    def __init__(self, message: str, requirement: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.requirement = requirement


class SourceWiped(SourceError):
    """The source's data was deleted (disconnect and delete) while this sync was running. The sync
    stops at its next write and stores nothing more; see Store.sync_fence."""

    def __init__(self, source: str = "") -> None:
        super().__init__(f"{source or 'source'} was disconnected and its data deleted during the sync.")
        self.source = source
