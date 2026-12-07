"""SPIC-7: a "disconnect and delete" leaves nothing behind whenever it happens during a sync (the
sync fence in Store), and iMessage keeps matching Messages after edits, unsends and deletes."""
from __future__ import annotations

import sqlite3
import threading

from safecontext.demo.fake_gmail import FakeGmail
from safecontext.demo.fake_messages import FakeFullDiskAccess, add_message, demo_names, make_messages_db
from safecontext.scrub.models import RawMessage
from safecontext.sources import default_sources
from safecontext.sources.imessage import EDITS_KEY, IMessageSource
from safecontext.store import GMAIL, Store
from safecontext.sync import Syncer


def _msg(i: int) -> RawMessage:
    return RawMessage(id=f"m{i}", thread_id=f"t{i}", label_ids=["INBOX", "UNREAD"],
                      headers={"from": "Sam Lee <sam@example.org>", "to": "alex@example.org",
                               "subject": f"Lunch plans {i}", "message-id": f"<m{i}@example.org>"},
                      text_body=f"Hi Alex, are we still on for lunch on day {i}? Sam",
                      internal_date_ms=1_700_000_000_000 + i * 1000)


def _gmail_setup(tmp_path, n=10, page_size=2):
    store, api = Store(tmp_path / "mail.db"), FakeGmail(page_size=page_size)
    for i in range(n):
        api.add(_msg(i), record=False)
    srcs = default_sources(store, gmail_factory=lambda a, m: api, gmail_connect=lambda m, e: api.email,
                           revoke_fn=lambda account, revoke=True: None)
    srcs.get("gmail").connect(mode="full")
    return store, api, srcs


def _nothing_left(store):
    assert store.counts(GMAIL) == (0, 0)
    assert store.search("lunch") == []
    for key in ("history_id", "account", "backfill_page_token", "backfill_start_history_id", "last_sync_ms",
                "auth_state", "sync_heartbeat"):
        assert store.get_state(GMAIL, key) is None, key


def _wipe_at_batch(tmp_path, batch, wipe):
    """Sync Gmail and, while batch number `batch` is being fetched, call wipe(store, srcs)."""
    store, api, srcs = _gmail_setup(tmp_path)
    mid, done = threading.Event(), threading.Event()

    def before_get(ids):
        if api.calls["get_batch"] == batch:
            mid.set()
            done.wait(5)
    api.before_get = before_get
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("r", srcs.get("gmail").sync()))
    t.start()
    assert mid.wait(5)
    wipe(store, srcs)
    done.set()
    t.join(10)
    assert not t.is_alive()
    return store, api, srcs, out["r"]


def test_wipe_during_first_batch_and_last_batch(tmp_path):
    for batch in (1, 5):  # the first fetch, and the last one (10 messages, 2 per page)
        d = tmp_path / f"b{batch}"
        store, _, srcs, result = _wipe_at_batch(d, batch, lambda s, srcs: srcs.disconnect("gmail", wipe=True))
        assert result.status == "cancelled"
        assert not srcs.get("gmail").connected
        _nothing_left(store)


def test_wipe_from_another_process_stops_the_sync(tmp_path):
    """`safecontext disconnect --wipe` runs in its own process: its own Store, its own connection."""
    def cli_wipe(store, srcs):
        other = Store(store.path)
        default_sources(other, revoke_fn=lambda account, revoke=True: None).disconnect("gmail", wipe=True)
        other.close()
    store, _, srcs, result = _wipe_at_batch(tmp_path, 2, cli_wipe)
    assert result.status == "cancelled"
    _nothing_left(store)


def test_reconnecting_after_a_wipe_mid_sync_syncs_everything(tmp_path):
    store, api, srcs, _ = _wipe_at_batch(tmp_path, 2, lambda s, srcs: srcs.disconnect("gmail", wipe=True))
    api.before_get = None
    g = srcs.get("gmail")
    g.connect(mode="full")
    r = g.sync()
    assert r.status == "ok" and r.phase == "backfill"  # no leftover history id skipping the first sync
    assert store.counts(GMAIL) == (10, 0)


def test_a_sync_that_took_its_fence_before_the_wipe_stores_nothing_after_a_reconnect(tmp_path):
    """The fence is taken before the connected check. A wipe and an immediate reconnect after that
    point still leave the old sync unable to write: the reconnect doesn't restore the old epoch."""
    store, api, srcs = _gmail_setup(tmp_path)
    out = {}

    def old_sync():
        with store.sync_fence(GMAIL):         # what BaseSource.sync does first
            other = threading.Thread(target=lambda: (srcs.disconnect("gmail", wipe=True),
                                                     srcs.get("gmail").connect(mode="full")))
            other.start()                          # the user deletes and reconnects, on the UI thread
            other.join(10)
            assert srcs.get("gmail").connected
            out["r"] = Syncer(store, api).run()   # the connected check passes; every write is refused
    t = threading.Thread(target=old_sync)
    t.start()
    t.join(10)
    assert out["r"].status == "cancelled"
    assert store.counts(GMAIL) == (0, 0)
    assert store.get_state(GMAIL, "history_id") is None


def test_other_sources_and_later_syncs_are_not_fenced_out(tmp_path):
    store, api, srcs = _gmail_setup(tmp_path, n=3)
    store.wipe_source("gcal")  # wiping another source doesn't touch Gmail's sync
    assert srcs.get("gmail").sync().status == "ok"
    assert store.counts(GMAIL) == (3, 0)
    srcs.disconnect("gmail", wipe=True)
    srcs.get("gmail").connect(mode="full")
    assert srcs.get("gmail").sync().status == "ok"  # a sync started after the wipe works normally
    assert store.counts(GMAIL) == (3, 0)


def test_full_wipe_also_stops_a_running_sync(tmp_path):
    store, _, srcs, result = _wipe_at_batch(tmp_path, 2, lambda s, srcs: s.wipe())
    assert result.status == "cancelled"
    _nothing_left(store)


# --- iMessage -------------------------------------------------------------------------------------

def _imessage(tmp_path):
    store = Store(tmp_path / "mail.db")
    db = make_messages_db(tmp_path / "Messages" / "chat.db")
    src = IMessageSource(store, db_path=db, access_fn=FakeFullDiskAccess(granted=True).check, names_fn=demo_names)
    src.connect()
    assert src.sync().status == "ok"
    return store, db, src


def _texts(db):
    con = sqlite3.connect(db)
    try:
        return [r[0] for r in con.execute("SELECT guid FROM message WHERE text IS NOT NULL AND text != '' "
                                          "ORDER BY ROWID")]
    finally:
        con.close()


def test_deleting_a_whole_conversation_removes_all_of_it(tmp_path):
    store, db, src = _imessage(tmp_path)
    con = sqlite3.connect(db)
    chat_id = con.execute("SELECT chat_id FROM chat_message_join GROUP BY chat_id ORDER BY count(*) DESC").fetchone()[0]
    guids = [r[0] for r in con.execute("SELECT m.guid FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID "
                                       "WHERE j.chat_id = ?", (chat_id,))]
    stored = [g for g in guids if store.read_item(g) is not None]
    assert stored
    # Deleted conversations go to Recently Deleted: the rows stay, unlinked from the chat.
    con.execute("DELETE FROM chat_message_join WHERE chat_id = ?", (chat_id,))
    con.commit()
    con.close()
    r = src.sync()
    assert r.status == "ok" and r.deleted >= len(stored)
    assert all(store.read_item(g) is None for g in guids)
    # Every other conversation is untouched.
    assert store.counts("imessage")[0] > 0


def test_unsending_every_message_of_a_conversation(tmp_path):
    store, db, src = _imessage(tmp_path)
    con = sqlite3.connect(db)
    chat_id = con.execute("SELECT MIN(chat_id) FROM chat_message_join").fetchone()[0]
    guids = [r[0] for r in con.execute("SELECT m.guid FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID "
                                       "WHERE j.chat_id = ?", (chat_id,))]
    con.execute("UPDATE message SET text = '', attributedBody = NULL, date_retracted = 5 WHERE ROWID IN "
                "(SELECT message_id FROM chat_message_join WHERE chat_id = ?)", (chat_id,))
    con.commit()
    con.close()
    assert src.sync().status == "ok"
    assert all(store.read_item(g) is None for g in guids)


def test_editing_twice_and_new_messages_in_the_same_sync(tmp_path):
    store, db, src = _imessage(tmp_path)
    guid = _texts(db)[0]
    con = sqlite3.connect(db)
    con.execute("UPDATE message SET text = 'first fix', date_edited = 10 WHERE guid = ?", (guid,))
    con.commit()
    con.close()
    con = sqlite3.connect(db)
    ident = con.execute("SELECT chat_identifier FROM chat WHERE style = 45 ORDER BY ROWID").fetchone()[0]
    con.close()
    add_message(db, ident, ident, "a brand new message about the picnic")
    assert src.sync().status == "ok"
    assert "first fix" in store.read_item(guid).body
    assert store.search("picnic")
    con = sqlite3.connect(db)
    con.execute("UPDATE message SET text = 'second fix', date_edited = 20 WHERE guid = ?", (guid,))
    con.commit()
    con.close()
    assert src.sync().status == "ok"
    body = store.read_item(guid).body
    assert "second fix" in body and "first fix" not in body
    assert store.search("first fix") == []
    # Nothing changed: the next sync reads no edit again.
    before = store.get_state("imessage", EDITS_KEY)
    r = src.sync()
    assert r.status == "ok" and r.fetched == 0 and r.deleted == 0
    assert store.get_state("imessage", EDITS_KEY) == before


def test_a_store_synced_before_the_edit_check_picks_up_old_edits(tmp_path):
    """Upgrading: no EDITS_KEY yet, so every edited message is read again once."""
    store, db, src = _imessage(tmp_path)
    guid = _texts(db)[1]
    con = sqlite3.connect(db)
    con.execute("UPDATE message SET text = 'edited before the upgrade', date_edited = 7 WHERE guid = ?", (guid,))
    con.commit()
    con.close()
    store.set_state("imessage", EDITS_KEY, None)
    assert src.sync().status == "ok"
    assert "edited before the upgrade" in store.read_item(guid).body


def test_a_message_recovered_from_recently_deleted_comes_back(tmp_path):
    """Recover in Messages puts the conversation link back with nothing new to read (QA, SPIC-7)."""
    store, db, src = _imessage(tmp_path)
    guid = _texts(db)[2]
    con = sqlite3.connect(db)
    rowid, = con.execute("SELECT ROWID FROM message WHERE guid = ?", (guid,)).fetchone()
    chat, = con.execute("SELECT chat_id FROM chat_message_join WHERE message_id = ?", (rowid,)).fetchone()
    con.execute("DELETE FROM chat_message_join WHERE message_id = ?", (rowid,))
    con.commit()
    assert src.sync().status == "ok"
    assert store.read_item(guid) is None
    con.execute("INSERT INTO chat_message_join VALUES (?, ?)", (chat, rowid))
    con.commit()
    con.close()
    assert src.sync().status == "ok"
    assert store.read_item(guid) is not None
    # Back to normal: the next sync reads nothing again.
    r = src.sync()
    assert r.status == "ok" and r.fetched == 0 and r.deleted == 0


def test_a_message_linked_to_a_conversation_late_is_stored(tmp_path):
    """A row with no conversation link isn't shown; once Messages links it, it's read like any other."""
    store, db, src = _imessage(tmp_path)
    con = sqlite3.connect(db)
    rowid, guid = con.execute("SELECT ROWID, guid FROM message WHERE text IS NOT NULL AND text != '' "
                              "ORDER BY ROWID DESC").fetchone()
    chat, = con.execute("SELECT chat_id FROM chat_message_join WHERE message_id = ?", (rowid,)).fetchone()
    con.execute("DELETE FROM chat_message_join WHERE message_id = ?", (rowid,))
    con.commit()
    store.delete([guid], "imessage")  # as if it had no link when it was first read
    assert src.sync().status == "ok" and store.read_item(guid) is None
    con.execute("INSERT INTO chat_message_join VALUES (?, ?)", (chat, rowid))
    con.commit()
    con.close()
    assert src.sync().status == "ok"
    assert store.read_item(guid) is not None
