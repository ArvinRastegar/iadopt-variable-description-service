"""An account's own password change, and what a password sign-in ends (D-065), through the routes.

Behavioural tests of ``components/password-change.md``. The pages are tested in
``frontend/test/password.change.browser.test.tsx``. Every test runs on a temporary database with the fake provider of
increment 2, so nothing reaches a real provider.

Seams the implementation keeps: the password checks are observed as calls of ``hashlib.pbkdf2_hmac``, which the auth
store makes; the new hash is made by the auth store's ``hash_password`` after the current password was checked and
before the change is written; a password sign-in checks the password with the auth store's ``verify_password`` before
its transaction; and the auth store's ``start_session`` starts a session inside the transaction of the change or the
sign-in. A session from before a sign-in ended the others is arranged in the database.
"""

from __future__ import annotations

import io
import json
import logging
from typing import Any, Callable, Dict, List
from unittest.mock import patch

from fastapi.testclient import TestClient
from increment1_support import run_cli
from increment2_support import PASSWORD_COOKIE, ROHUB_COOKIE, OidcTestCase

from app.storage import StorageBusy

CHANGE = "/api/auth/me/password"
ME = "/api/auth/me"
OLD = "password-123"
NEW = "a new long passphrase"
WRONG = {"detail": "The current password is wrong.", "reason": "wrong_password"}
BY_COMMAND = {"detail": "Passwords are changed with the owner password command.", "reason": "password_by_command"}


class PasswordChangeTestCase(OidcTestCase):
    """`local`, as the live site: `admin` (bootstrap) is the owner, `carol` an admin, `bob` an ordinary account."""

    mode = "local"

    def setUp(self) -> None:
        super().setUp()
        self.bob = self.store.create_user(username="bob", password=OLD, display_name="Bob", email="bob@example.org")
        self.carol = self.store.create_user(username="carol", password=OLD, display_name="Carol", email="carol@example.org")
        self.execute("UPDATE users SET roles = ? WHERE id = ?", json.dumps(["admin", "user"]), self.carol["id"])
        code, out = run_cli("owner", "bind", "--username", "admin")
        self.assertEqual(code, 0, out)

    # ----------------------------------------------------------------- arrangement and observation

    def change(self, browser: TestClient, current: str = OLD, new: str = NEW, **kwargs: Any) -> Any:
        return browser.post(CHANGE, json={"current_password": current, "new_password": new}, **kwargs)

    def signs_in(self, username: str, password: str) -> int:
        """The answer of a password sign-in from a new browser; a success ends the account's other sessions."""
        return self.browser().post("/api/auth/login", json={"username": username, "password": password}).status_code

    def sessions(self, account_id: int) -> Dict[str, List[str]]:
        """The token hashes of an account's sessions, by kind."""
        return {
            table: [row["token_hash"] for row in self.rows(f"SELECT token_hash FROM {table} WHERE user_id = ? ORDER BY token_hash", account_id)]
            for table in ("sessions", "oidc_sessions")
        }

    def changes(self, account_id: int) -> List[Dict[str, Any]]:
        return self.rows(
            "SELECT actor_user_id, actor_kind, reason FROM account_history WHERE user_id = ? AND action = 'password_changed'", account_id
        )

    def link_bob_to_ada(self) -> None:
        """Bob's account also holds ada's ROHub identity, so that it can hold sessions of both kinds."""
        code, out = run_cli("legacy", "link", "--account", str(self.bob["id"]), "--issuer", self.provider.issuer,
                            "--subject", "subject-ada", "--reason", "A test.")
        self.assertEqual(code, 0, out)


# ------------------------------------------------------------------------------------------------
# Section 3: the route
# ------------------------------------------------------------------------------------------------


class ChangeTests(PasswordChangeTestCase):
    def test_a_user_an_admin_and_the_owner_each_change_their_own_password(self):
        for username, password in (("bob", OLD), ("carol", OLD), ("admin", "admin-password")):
            with self.subTest(username=username):
                browser = self.password_browser(username, password)
                response = self.change(browser, current=password)
                self.assertEqual((response.status_code, response.content), (204, b""), response.text)
                self.assertEqual(self.me(browser)["user"]["username"], username)
                self.assertEqual(self.signs_in(username, password), 401)
                self.assertEqual(self.signs_in(username, NEW), 200)
                account_id = self.account_id(username)
                self.assertEqual(self.changes(account_id), [{"actor_user_id": account_id, "actor_kind": "account", "reason": None}])

    def test_a_change_ends_every_other_session_and_gives_this_browser_a_new_one(self):
        self.settings(auth_mode_raw="both")
        self.link_bob_to_ada()
        carol = self.password_browser("carol", OLD)
        browser = self.password_browser("bob", OLD)
        rohub, another = self.signed_in(), self.signed_in()  # the same account through ROHub, in two more browsers
        self.assertEqual(self.me(rohub)["user"]["id"], self.bob["id"])
        # A password session from before a sign-in ended the others (section 8).
        self.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ip_address, user_agent) "
            "SELECT 'an-earlier-session', user_id, created_at, expires_at, ip_address, user_agent FROM sessions WHERE user_id = ?",
            self.bob["id"],
        )
        before = self.sessions(self.bob["id"])
        self.assertEqual((len(before["sessions"]), len(before["oidc_sessions"])), (2, 2))
        old_cookie = browser.cookies[PASSWORD_COOKIE]
        response = self.change(browser)
        self.assertEqual(response.status_code, 204, response.text)
        self.assertIn(PASSWORD_COOKIE, self.set_cookies(response))
        after = self.sessions(self.bob["id"])
        self.assertEqual((len(after["sessions"]), after["oidc_sessions"]), (1, []))
        self.assertNotIn(after["sessions"][0], before["sessions"])
        me = self.me(browser)
        self.assertEqual((me["user"]["username"], me["sign_in"]), ("bob", "password"))
        earlier = self.browser()
        earlier.cookies.set(PASSWORD_COOKIE, old_cookie)
        for case, other in (("this browser's earlier session", earlier), ("a ROHub session", rohub), ("another ROHub session", another)):
            with self.subTest(case=case):
                self.assertEqual(other.get(ME).status_code, 401)
        self.assertEqual(self.me(carol)["user"]["username"], "carol")

    def test_a_change_from_a_rohub_session_leaves_the_browser_with_a_password_session(self):
        self.settings(auth_mode_raw="both")
        self.link_bob_to_ada()
        browser = self.signed_in()
        response = self.change(browser, headers=self.csrf_headers(browser))
        self.assertEqual(response.status_code, 204, response.text)
        self.assertNotIn(ROHUB_COOKIE, browser.cookies)
        me = self.me(browser)
        self.assertEqual((me["user"]["id"], me["sign_in"]), (self.bob["id"], "password"))
        self.assertEqual(self.sessions(self.bob["id"])["oidc_sessions"], [])

    def test_a_wrong_current_password_is_refused_and_changes_nothing(self):
        browser = self.password_browser("bob", OLD)
        before = (self.password_hash("bob"), self.sessions(self.bob["id"]))
        response = self.change(browser, current="not-the-password")
        self.assertEqual((response.status_code, response.json()), (403, WRONG))
        self.assertNotIn("set-cookie", response.headers)
        self.assertEqual((self.password_hash("bob"), self.sessions(self.bob["id"])), before)
        self.assertEqual(self.changes(self.bob["id"]), [])
        self.assertEqual(self.me(browser)["user"]["username"], "bob")

    def test_a_body_that_is_not_valid_answers_422_takes_no_try_and_writes_no_audit(self):
        self.use_limiter_clock()
        browser = self.password_browser("bob", OLD)
        valid = {"current_password": OLD, "new_password": NEW}
        bodies: List[Dict[str, Any]] = [
            {"content": b"current_password=password-123&new_password=a+new+long+passphrase",
             "headers": {"Content-Type": "application/x-www-form-urlencoded"}},
            {"content": json.dumps(valid).encode(), "headers": {"Content-Type": "text/plain"}},
            {"content": b"{", "headers": {"Content-Type": "application/json"}},
            {"json": {}}, {"json": {"current_password": OLD}}, {"json": {"new_password": NEW}},
            {"json": {**valid, "current_password": ""}}, {"json": {**valid, "current_password": "p" * 1025}},
            {"json": {**valid, "new_password": "fourteen-chars"}}, {"json": {**valid, "new_password": "p" * 1025}},
            {"json": {**valid, "new_password": None}},
        ]
        audit_before, hash_before = len(self.rows("SELECT id FROM audit_events")), self.password_hash("bob")
        with self.spying() as spy:
            for body in bodies:
                with self.subTest(body=str(body)[:70]):
                    self.assertEqual(browser.post(CHANGE, **body).status_code, 422)
        self.assertEqual(spy.calls, [])
        self.assertEqual((len(self.rows("SELECT id FROM audit_events")), self.password_hash("bob")), (audit_before, hash_before))
        with self.spying(real=False):  # none of them took a try: ten more reach the password check
            for _ in range(10):
                self.assertEqual(self.change(browser, current="wrong").status_code, 403)

    def test_it_takes_15_and_1024_characters_exactly_as_sent(self):
        spaced = " ü" + "x" * 12 + " "
        self.assertEqual(len(spaced), 15)
        for username, new in (("bob", spaced), ("carol", "q" * 1024)):
            with self.subTest(length=len(new)):
                self.assertEqual(self.change(self.password_browser(username, OLD), new=new).status_code, 204)
                if new == spaced:
                    self.assertEqual(self.signs_in(username, new.strip()), 401)
                self.assertEqual(self.signs_in(username, new), 200)


class RaceTests(PasswordChangeTestCase):
    def test_a_block_or_another_change_between_the_check_and_the_write_is_refused(self):
        other_hash = self.store.hash_password("somebody-else-set-this")
        meanwhile: Dict[str, Callable[[int], None]] = {
            "another change": lambda account_id: self.execute("UPDATE users SET password_hash = ? WHERE id = ?", other_hash, account_id),
            "a block": lambda account_id: self.execute("UPDATE users SET is_active = 0 WHERE id = ?", account_id),
        }
        for (case, interfere), username in zip(meanwhile.items(), ("bob", "carol")):
            with self.subTest(case=case):
                account_id = self.account_id(username)
                browser = self.password_browser(username, OLD)
                expected = other_hash if case == "another change" else self.password_hash(username)
                make_hash = self.store.hash_password

                def interfering(password: str, account_id: int = account_id, interfere: Callable[[int], None] = interfere,
                                make_hash: Callable[[str], str] = make_hash) -> str:
                    interfere(account_id)
                    return make_hash(password)

                with patch.object(self.store, "hash_password", side_effect=interfering) as hashed:
                    response = self.change(browser)
                self.assertEqual(hashed.call_count, 1)
                self.assertEqual((response.status_code, response.json()), (403, WRONG))
                self.assertNotIn("set-cookie", response.headers)
                self.assertEqual(self.password_hash(username), expected)
                self.assertEqual(self.changes(account_id), [])
                self.assertEqual(self.audit("auth.password_changed"), [])

    def test_a_sign_in_whose_password_changes_after_its_check_is_refused_and_ends_no_session(self):
        signed_in = self.password_browser("bob", OLD)
        failed = len(self.audit("auth.login_failed"))
        other_hash = self.store.hash_password("somebody-else-set-this")
        check = self.store.verify_password

        def check_then_change(password: str, password_hash: str) -> bool:
            checked = check(password, password_hash)
            self.execute("UPDATE users SET password_hash = ? WHERE id = ?", other_hash, self.bob["id"])
            return checked

        with patch.object(self.store, "verify_password", side_effect=check_then_change):
            response = self.browser().post("/api/auth/login", json={"username": "bob", "password": OLD})
        self.assertEqual(response.status_code, 401, response.text)
        self.assertEqual(len(self.audit("auth.login_failed")), failed + 1)
        self.assertEqual(len(self.sessions(self.bob["id"])["sessions"]), 1)
        self.assertEqual(self.me(signed_in)["user"]["username"], "bob")

    def test_a_sign_in_records_itself_and_starts_its_session_in_one_transaction(self):
        # So no change can come between the check and the session: another connection sees nothing of the sign-in
        # while its session starts.
        mark = "2000-01-01T00:00:00+00:00"
        self.execute("UPDATE users SET last_login_at = ? WHERE id = ?", mark, self.bob["id"])
        seen: List[Any] = []
        start_session = self.store.start_session

        def look_then_start(*args: Any) -> str:
            seen.append(self.rows("SELECT last_login_at FROM users WHERE id = ?", self.bob["id"])[0]["last_login_at"])
            return start_session(*args)

        with patch.object(self.store, "start_session", side_effect=look_then_start):
            response = self.browser().post("/api/auth/login", json={"username": "bob", "password": OLD})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(seen, [mark])
        self.assertNotEqual(self.rows("SELECT last_login_at FROM users WHERE id = ?", self.bob["id"])[0]["last_login_at"], mark)

    def test_a_change_whose_new_session_cannot_start_changes_nothing(self):
        browser = self.password_browser("bob", OLD)
        before = (self.password_hash("bob"), self.sessions(self.bob["id"]))
        start_session = self.store.start_session

        def start_then_fail(*args: Any) -> str:
            start_session(*args)
            raise StorageBusy("database is locked")

        with patch.object(self.store, "start_session", side_effect=start_then_fail), self.assertRaises(StorageBusy):
            self.change(browser)
        self.assertEqual((self.password_hash("bob"), self.sessions(self.bob["id"])), before)
        self.assertEqual(self.changes(self.bob["id"]), [])
        self.assertEqual(self.audit("auth.password_changed"), [])
        self.assertEqual(self.me(browser)["user"]["username"], "bob")


# ------------------------------------------------------------------------------------------------
# Section 3: where no password signs in, and accounts without one
# ------------------------------------------------------------------------------------------------


class ModeTests(PasswordChangeTestCase):
    def test_in_oidc_the_route_refuses_everyone_and_changes_nothing(self):
        self.settings(auth_mode_raw="oidc")
        owner = self.browser()
        signed_in = owner.post("/api/auth/owner-login", json={"username": "admin", "password": "admin-password"})
        self.assertEqual(signed_in.status_code, 200, signed_in.text)
        ada = self.signed_in()
        hashes = {name: self.password_hash(name) for name in ("admin", "ada")}
        for case, browser, current in (("the owner", owner, "admin-password"), ("a ROHub account", ada, "anything")):
            with self.subTest(case=case):
                response = self.change(browser, current=current, headers=self.csrf_headers(browser))
                self.assertEqual((response.status_code, response.json()), (400, BY_COMMAND))
                self.assertNotIn("set-cookie", response.headers)
        without_token = self.change(owner, current="admin-password")
        self.assertEqual((without_token.status_code, without_token.json()["reason"]), (403, "csrf_failed"))
        self.assertEqual({name: self.password_hash(name) for name in ("admin", "ada")}, hashes)
        self.assertEqual(self.changes(self.account_id("admin")), [])
        self.assertEqual(self.audit("auth.password_changed") + self.audit("auth.password_change_failed"), [])
        self.assertEqual(self.me(owner)["user"]["username"], "admin")

    def test_without_a_session_it_answers_401_and_without_accounts_409(self):
        self.assertEqual(self.change(self.browser()).status_code, 401)
        self.store.enabled = False
        response = self.change(self.browser())
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"detail": "Passwords need accounts, and authentication is disabled.", "reason": "accounts_disabled"}),
        )

    def test_an_account_without_a_usable_password_is_refused(self):
        self.settings(auth_mode_raw="both")
        ada = self.signed_in()
        response = self.change(ada, current="anything", headers=self.csrf_headers(ada))
        self.assertEqual(
            (response.status_code, response.json()),
            (400, {"detail": "This account's email and sign-in belong to its identity provider.", "reason": "provider_account"}),
        )
        self.assertEqual(self.password_hash("ada"), "!")
        self.assertEqual(self.me(ada)["sign_in"], "rohub")


# ------------------------------------------------------------------------------------------------
# Section 4: the limit
# ------------------------------------------------------------------------------------------------


class LimitTests(PasswordChangeTestCase):
    def test_ten_tries_per_account_then_one_a_minute_and_other_accounts_unaffected(self):
        clock = self.use_limiter_clock()
        bob, carol = self.password_browser("bob", OLD), self.password_browser("carol", OLD)
        with self.spying(real=False) as spy:
            for n in range(10):  # from ten addresses: the tries are the account's
                response = self.change(bob, current="wrong", headers={"X-Forwarded-For": f"198.51.100.{n}"})
                self.assertEqual(response.status_code, 403)
            self.assertEqual(len(spy.calls), 10)
            refused = self.change(bob)
            self.assertEqual(refused.status_code, 429, refused.text)
            wait = int(refused.headers["retry-after"])
            self.assertGreaterEqual(wait, 1)
            self.assertEqual(refused.json(), {"detail": f"Too many requests. Try again in {wait} seconds.", "reason": "rate_limited"})
            self.assertEqual(len(spy.calls), 10, "no password is checked beyond the limit")
            self.assertEqual(self.change(carol, current="wrong").status_code, 403)
            self.assertEqual(bob.post(CHANGE, json={}).status_code, 422)  # an invalid body is refused before the limit
            clock.advance(60)
            self.assertEqual(self.change(bob, current="wrong").status_code, 403)
            self.assertEqual(self.change(bob, current="wrong").status_code, 429)
        self.assertEqual(len(spy.calls), 12)
        self.assertEqual(len(self.audit("auth.password_change_failed")), 12)  # the wrong tries alone are audited


# ------------------------------------------------------------------------------------------------
# Section 5: audit and logs
# ------------------------------------------------------------------------------------------------


class AuditTests(PasswordChangeTestCase):
    def test_a_change_and_a_wrong_try_are_audited_and_nothing_secret_is_written(self):
        root = logging.getLogger()
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setLevel(logging.DEBUG)
        root.addHandler(handler)
        self.addCleanup(root.removeHandler, handler)
        previous = root.level
        root.setLevel(logging.DEBUG)
        self.addCleanup(root.setLevel, previous)

        browser = self.password_browser("bob", OLD)
        old_cookie = browser.cookies[PASSWORD_COOKIE]
        self.assertEqual(self.change(browser, current="a-wrong-password").status_code, 403)
        self.assertEqual(self.change(browser).status_code, 204)
        for action, status in (("auth.password_change_failed", 403), ("auth.password_changed", 204)):
            with self.subTest(action=action):
                self.assertEqual([(row["user_id"], row["status_code"]) for row in self.audit(action)], [(self.bob["id"], status)])
        new_hash = self.password_hash("bob")
        _, salt, digest = new_hash.split("$")[1:]
        secrets = (OLD, "a-wrong-password", NEW, new_hash, salt, digest, old_cookie, browser.cookies[PASSWORD_COOKIE])
        tables = [row["name"] for row in self.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'users'")]
        written = "".join(json.dumps(self.rows(f"SELECT * FROM {table}")) for table in tables) + stream.getvalue()
        for secret in secrets:
            self.assertNotIn(secret, written)


# ------------------------------------------------------------------------------------------------
# Section 8: a sign-in ends the account's other sessions
# ------------------------------------------------------------------------------------------------


class SignInTests(PasswordChangeTestCase):
    def test_a_password_sign_in_ends_the_accounts_other_sessions_of_both_kinds(self):
        self.settings(auth_mode_raw="both")
        self.link_bob_to_ada()
        carol = self.password_browser("carol", OLD)
        first = self.password_browser("bob", OLD)
        rohub = self.signed_in()  # the same account through ROHub, in another browser
        self.assertEqual(self.me(rohub)["user"]["id"], self.bob["id"])
        self.assertEqual(self.me(first)["user"]["username"], "bob")  # a ROHub sign-in ended no other browser's session

        second = self.password_browser("bob", OLD)
        self.assertEqual((first.get(ME).status_code, rohub.get(ME).status_code), (401, 401))
        self.assertEqual(self.me(second)["user"]["username"], "bob")
        sessions = self.sessions(self.bob["id"])
        self.assertEqual((len(sessions["sessions"]), sessions["oidc_sessions"]), (1, []))
        self.assertEqual(self.me(carol)["user"]["username"], "carol")

    def test_the_owners_route_ends_the_owners_other_sessions(self):
        self.settings(auth_mode_raw="oidc")
        credentials = {"username": "admin", "password": "admin-password"}
        first, second = self.browser(), self.browser()
        self.assertEqual(first.post("/api/auth/owner-login", json=credentials).status_code, 200)
        self.assertEqual(self.me(first)["user"]["username"], "admin")
        self.assertEqual(second.post("/api/auth/owner-login", json=credentials).status_code, 200)
        self.assertEqual(first.get(ME).status_code, 401)
        self.assertEqual(self.me(second)["user"]["username"], "admin")

    def test_a_refused_sign_in_ends_no_session(self):
        browser = self.password_browser("bob", OLD)
        self.assertEqual(self.signs_in("bob", "not-the-password"), 401)
        self.assertEqual(self.me(browser)["user"]["username"], "bob")

    def test_a_rohub_sign_in_ends_no_session_of_another_browser(self):
        self.settings(auth_mode_raw="both")
        self.link_bob_to_ada()
        password, one, other = self.password_browser("bob", OLD), self.signed_in(), self.signed_in()
        for browser in (password, one, other):
            self.assertEqual(self.me(browser)["user"]["id"], self.bob["id"])
