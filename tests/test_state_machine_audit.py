"""Tests from the implicit-state-machine audit (SPIC-6). Findings 1 and 2 are fixed (SPIC-7); the
tests for findings 4 and 5 still pin open bugs and are marked as expected failures until fixed."""
from __future__ import annotations

import sqlite3
import threading

import pytest

from safecontext.demo.fake_gmail import FakeGmail
from safecontext.demo.fake_messages import FakeFullDiskAccess, demo_names, make_messages_db
from safecontext.scrub.models import RawMessage
from safecontext.sources import default_sources
from safecontext.sources.imessage import IMessageSource
from safecontext.store import GMAIL, Store
from safecontext.sync import Syncer


def _msg(i: int, unread: bool = True) -> RawMessage:
    return RawMessage(id=f"m{i}", thread_id=f"t{i}", label_ids=["INBOX"] + (["UNREAD"] if unread else []),
                      headers={"from": "Sam Lee <sam@example.org>", "to": "alex@example.org",
                               "subject": f"Lunch plans {i}", "message-id": f"<m{i}@example.org>"},
                      text_body=f"Hi Alex, are we still on for lunch on day {i}? Sam",
                      internal_date_ms=1_700_000_000_000 + i * 1000)


OPEN_FINDING_4 = pytest.mark.xfail(strict=True, reason="SPIC-6 finding 4 (Gmail mode switch keeps old content): "
                                                        "still open, not part of SPIC-7")
OPEN_FINDING_5 = pytest.mark.xfail(strict=True, reason="SPIC-6 finding 5 (read state after history expiry): "
                                                        "still open, not part of SPIC-7")


def _gmail(store, api, revokes=None):
    return default_sources(store, gmail_factory=lambda a, m: api, gmail_connect=lambda m, e: api.email,
                           revoke_fn=lambda account, revoke=True: (revokes or []).append(revoke))


@OPEN_FINDING_5
def test_read_state_is_refreshed_after_history_expires(tmp_path):
    """sync.py _incremental: a HistoryExpired resync resets labels_state but not read_state, and
    the backfill skips ids already stored, so mail read in Gmail during the gap stays unread here."""
    store, api = Store(tmp_path / "mail.db"), FakeGmail()
    for i in range(3):
        api.add(_msg(i), record=False)
    Syncer(store, api).run()
    api.relabel("m0", remove=["UNREAD"])  # read in Gmail while SafeContext was closed for over a week
    api.expire_history()
    assert Syncer(store, api).run().phase == "resync"
    assert store.unread_count(GMAIL) == 2


def test_disconnect_and_delete_during_a_sync_leaves_nothing_behind(tmp_path):
    """backend.disconnect_source waits at most 30 s for a running sync, with no way to stop it, then
    wipes. With Calendar on the same Google account the grant isn't revoked, so the sync keeps going."""
    store, api = Store(tmp_path / "mail.db"), FakeGmail(page_size=2)
    for i in range(10):
        api.add(_msg(i), record=False)
    srcs = _gmail(store, api)
    srcs.get("gmail").connect(mode="full")
    store.set_state("gcal", "account", api.email)  # Calendar connected on the same account
    mid_sync, wiped = threading.Event(), threading.Event()

    def before_get(ids):
        if api.calls["get_batch"] == 2:
            mid_sync.set()
            wiped.wait(5)
    api.before_get = before_get
    t = threading.Thread(target=srcs.get("gmail").sync)
    t.start()
    assert mid_sync.wait(5)
    srcs.disconnect("gmail", wipe=True)  # what disconnect_source does once its 30 s join times out
    wiped.set()
    t.join(10)
    assert not srcs.get("gmail").connected
    assert store.counts(GMAIL) == (0, 0)          # fails: mail the user deleted is back
    assert store.search("lunch") == []            # ...and AI tools can search it
    assert store.get_state(GMAIL, "history_id") is None


@OPEN_FINDING_4
def test_switching_to_headers_only_removes_stored_bodies(tmp_path):
    """GmailSource.connect only rewrites sync_mode; stored rows keep the old mode's content."""
    store, api = Store(tmp_path / "mail.db"), FakeGmail()
    for i in range(3):
        api.add(_msg(i), record=False)
    g = _gmail(store, api).get("gmail")
    g.connect(mode="full")
    g.sync()
    g.connect(mode="headers")  # safecontext connect --headers-only
    g.sync()
    assert all(not store.read_item(f"m{i}").body for i in range(3))


@OPEN_FINDING_4
def test_switching_to_full_fetches_bodies(tmp_path):
    store, api = Store(tmp_path / "mail.db"), FakeGmail()
    for i in range(3):
        api.add(_msg(i), record=False)
    g = _gmail(store, api).get("gmail")
    g.connect(mode="headers")
    g.sync()
    g.connect(mode="full")
    g.sync()
    assert all(store.read_item(f"m{i}").body for i in range(3))


def test_imessage_unsent_edited_and_deleted_messages_follow_messages(tmp_path):
    """ReaderSyncer reads only ROWID > cursor, so rows changed or removed after a sync never update."""
    store = Store(tmp_path / "mail.db")
    db = make_messages_db(tmp_path / "Messages" / "chat.db")
    src = IMessageSource(store, db_path=db, access_fn=FakeFullDiskAccess(granted=True).check, names_fn=demo_names)
    src.connect()
    assert src.sync().status == "ok"
    con = sqlite3.connect(db)
    unsent, edited, deleted = [r[0] for r in con.execute(
        "SELECT guid FROM message WHERE text IS NOT NULL AND text != '' ORDER BY ROWID LIMIT 3")]
    con.execute("UPDATE message SET text='', attributedBody=NULL, date_retracted=1 WHERE guid=?", (unsent,))
    con.execute("UPDATE message SET text='corrected text', date_edited=1 WHERE guid=?", (edited,))
    con.execute("DELETE FROM chat_message_join WHERE message_id=(SELECT ROWID FROM message WHERE guid=?)", (deleted,))
    con.execute("DELETE FROM message WHERE guid=?", (deleted,))
    con.commit()
    con.close()
    assert src.sync().status == "ok"
    assert store.read_item(unsent) is None
    assert store.read_item(deleted) is None
    assert "corrected text" in store.read_item(edited).body
