import os
import pathlib
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient

from app.auth import AuthStore, utc_iso, utc_now
from app import main
from app.core import config as core_config
from app.core import dependencies as core_deps
from app.routers import decompose as decompose_router
from app.routers import nanopub as nanopub_router
from app.routers.system import readiness_checks


class ProviderConfigurationTests(unittest.TestCase):
    # Provider parsing lives in the app.core.config leaf.
    def test_missing_allowlist_enables_both_providers(self):
        self.assertEqual(
            core_config._parse_enabled_model_providers(None),
            ["openrouter", "psnc"],
        )

    def test_single_provider_is_supported(self):
        self.assertEqual(core_config._parse_enabled_model_providers("psnc"), ["psnc"])
        self.assertEqual(core_config._parse_enabled_model_providers("openrouter"), ["openrouter"])

    def test_invalid_provider_is_rejected(self):
        with self.assertRaises(RuntimeError):
            core_config._parse_enabled_model_providers("psnc,unknown")


class ReadinessTests(unittest.TestCase):
    def test_linking_asks_for_the_keys_the_runs_use_and_no_other(self):
        """A site that offers only OpenRouter's models is ready without PSNC's key; one that offers PSNC's is not."""
        for provider, ready in (("openrouter", True), ("psnc", False)):
            with self.subTest(provider), patch.multiple(
                core_config.settings, enabled_model_providers_raw=provider, enable_wikidata_linking=True,
                openrouter_api_key="sk-made-up", psnc_api_key=None,
            ):
                self.assertEqual(all(readiness_checks().values()), ready)


class AuthApiTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.env_patcher = patch.dict(
            os.environ,
            {
                "IADOPT_BOOTSTRAP_ADMIN_USERNAME": "admin",
                "IADOPT_BOOTSTRAP_ADMIN_PASSWORD": "admin-password",
                "IADOPT_BOOTSTRAP_ADMIN_DISPLAY_NAME": "Admin User",
            },
        )
        self.env_patcher.start()
        # Routers bind the canonical auth_store singleton (app.core.dependencies)
        # at import time, so we reconfigure that object in place rather than
        # swapping a module attribute, then restore it in tearDown.
        self.store = core_deps.auth_store
        self._saved = {
            "db_path": self.store.db_path,
            "enabled": self.store.enabled,
            "session_secret": self.store.session_secret,
            "cookie_secure": self.store.cookie_secure,
        }
        self.store.db_path = pathlib.Path(self.temp_dir.name) / "iadopt.sqlite3"
        self.store.enabled = True
        self.store.session_secret = "test-secret"
        self.store.cookie_secure = False
        self.store.init()
        self.client = TestClient(main.app)

    def tearDown(self):
        for attr, value in self._saved.items():
            setattr(self.store, attr, value)
        self.env_patcher.stop()
        self.temp_dir.cleanup()

    def login(self, username="admin", password="admin-password"):
        response = self.client.post(
            "/api/auth/login",
            json={"username": username, "password": password},
        )
        self.assertEqual(response.status_code, 200)

    def test_visualizer_metadata_is_available_without_login(self):
        expected_keys = {
            "/api/model-options": {"default_model_provider", "default_model_name", "model_names", "providers"},
            "/api/nanopub/preparation-options": {
                "conforms_to_uri", "created_with_label",
            },
        }
        for path, keys in expected_keys.items():
            with self.subTest(path=path):
                response = self.client.get(path)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(set(response.json()), keys)
                self.assertNotIn("iadopt_session", response.cookies)

    def test_public_metadata_exemption_only_allows_get(self):
        for path in ("/api/model-options", "/api/nanopub/preparation-options"):
            for method in ("POST", "PUT", "PATCH", "DELETE", "HEAD"):
                with self.subTest(path=path, method=method):
                    response = self.client.request(method, path)
                    self.assertEqual(response.status_code, 401)

    def test_anonymous_protected_operations_cannot_reach_services(self):
        operations = (
            ("POST", "/api/decompose", {"definition": "air temperature"}),
            ("POST", "/api/decompose/stream", {"definition": "air temperature"}),
            ("POST", "/api/nanopub/publish", {"ttl": "<https://example.org/v> a <https://w3id.org/iadopt/ont/Variable> .", "creator_orcid_id": "0000-0002-1825-0097"}),
            ("POST", "/api/nanopub/retract", {"nanopub_uri": "https://example.org/nanopub", "creator_orcid_id": "0000-0002-1825-0097"}),
            ("POST", "/api/events", {"action": "visualize", "payload": {"ttl": "private input"}}),
            ("POST", "/api/admin/users", {"username": "guest", "password": "password-123"}),
            ("PATCH", "/api/admin/users/1", {"display_name": "Changed"}),
            ("POST", "/api/auth/logout", {}),
        )
        # Stop any accidental regression before LLM calls, signing-key access, or
        # registry calls; the assertion below also requires these guards stay unused.
        with (
            patch.object(decompose_router, "run_pipeline", side_effect=AssertionError("Unexpected LLM call")) as pipeline,
            patch.object(decompose_router, "stream_pipeline_events", side_effect=AssertionError("Unexpected LLM call")) as stream,
            patch.object(nanopub_router, "get_nanopub_profile", side_effect=AssertionError("Unexpected signing access")) as profile,
            patch.object(self.store, "audit_event") as audit,
        ):
            for method, path, body in operations:
                with self.subTest(path=path, method=method):
                    response = self.client.request(method, path, json=body)
                    self.assertEqual(response.status_code, 401)
            pipeline.assert_not_called()
            stream.assert_not_called()
            profile.assert_not_called()
            audit.assert_not_called()

    def test_login_succeeds_and_fails(self):
        failed = self.client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "wrong"},
        )
        self.assertEqual(failed.status_code, 401)

        success = self.client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "admin-password"},
        )
        self.assertEqual(success.status_code, 200)
        self.assertIn("iadopt_session", success.cookies)

    def test_inactive_user_cannot_login(self):
        """A blocked account cannot sign in.

        Blocking, through its own route, replaces disabling an account through an update.
        """
        user = self.store.create_user(username="disabled", password="password-123")
        self.login()
        blocked = self.client.post(f"/api/admin/users/{user['id']}/block", json={"reason": "Test block."})
        self.assertEqual(blocked.status_code, 200)

        response = self.client.post(
            "/api/auth/login",
            json={"username": "disabled", "password": "password-123"},
        )

        self.assertEqual(response.status_code, 401)

    def test_admin_can_create_block_and_reset_user(self):
        """An update no longer disables an account
        ("Use block or unblock."); the block route does, and the refused update changes nothing.
        """
        self.login()
        created = self.client.post(
            "/api/admin/users",
            json={
                "username": "alice",
                "password": "password-123",
                "display_name": "Alice",
                "email": "alice@example.org",
                "roles": ["user"],
                "is_active": True,
            },
        )
        self.assertEqual(created.status_code, 200)
        user_id = created.json()["user"]["id"]

        disabled = self.client.patch(
            f"/api/admin/users/{user_id}",
            json={"is_active": False, "password": "new-password-123"},
        )
        self.assertEqual((disabled.status_code, disabled.json()["detail"]), (400, "Use block or unblock."))
        self.assertEqual(self.client.post("/api/auth/login", json={"username": "alice", "password": "password-123"}).status_code, 200)
        self.login()

        reset = self.client.patch(f"/api/admin/users/{user_id}", json={"password": "new-password-123"})
        self.assertEqual(reset.status_code, 200)
        blocked = self.client.post(f"/api/admin/users/{user_id}/block", json={"reason": "Test block."})
        self.assertEqual(blocked.status_code, 200)
        self.assertTrue(blocked.json()["user"]["blocked"])

        login = self.client.post(
            "/api/auth/login",
            json={"username": "alice", "password": "new-password-123"},
        )
        self.assertEqual(login.status_code, 401)

    def test_the_last_admin_guard_gives_way_to_the_owner_rules(self):
        """The last-active-admin guard is gone. An
        update cannot disable anyone, nobody blocks their own account, and without an owner no
        admin can be blocked or lose admin, so the set of admins cannot shrink.
        """
        self.login()
        admin = next(user for user in self.store.list_users() if user["username"] == "admin")

        response = self.client.patch(
            f"/api/admin/users/{admin['id']}",
            json={"is_active": False},
        )
        self.assertEqual((response.status_code, response.json()["detail"]), (400, "Use block or unblock."))

        own = self.client.post(f"/api/admin/users/{admin['id']}/block", json={"reason": "Test block."})
        self.assertEqual(
            (own.status_code, own.json()),
            (403, {"detail": "You cannot block or unblock your own account.", "reason": "own_account"}),
        )
        self.assertTrue(self.store.get_user(admin["id"])["is_active"])

    def test_decompose_and_nanopub_failures_are_audited(self):
        self.login()

        with patch.object(decompose_router, "run_pipeline") as run_pipeline:
            run_pipeline.return_value = {
                "raw_llm_output": "{}",
                "parsed_json": {"definition": "air temperature"},
                "schema_valid": True,
                "validation_errors": [],
                "enriched_json": {},
                "ttl": "@prefix ex: <http://example.org/> .",
            }
            response = self.client.post(
                "/api/decompose",
                json={"definition": "air temperature"},
            )
        self.assertEqual(response.status_code, 200)

        publish = self.client.post(
            "/api/nanopub/publish",
            json={"ttl": "not turtle", "creator_orcid_id": "0000-0002-1825-0097"},
        )
        self.assertEqual(publish.status_code, 400)

        retract = self.client.post(
            "/api/nanopub/retract",
            json={"nanopub_uri": "not-a-nanopub", "creator_orcid_id": "0000-0002-1825-0097"},
        )
        self.assertEqual(retract.status_code, 400)

        actions = [event["action"] for event in self.store.get_audit_events(limit=20)]
        self.assertIn("decompose", actions)
        self.assertIn("nanopub.publish", actions)
        self.assertIn("nanopub.retract", actions)

    def test_retention_cleanup_removes_old_audit_rows(self):
        self.store.audit_event(action="recent")
        with self.store._connect() as conn:
            conn.execute(
                """
                INSERT INTO audit_events (created_at, action)
                VALUES (?, ?)
                """,
                (utc_iso(utc_now().replace(year=2000)), "old"),
            )

        self.store.cleanup_old_audit(force=True)
        actions = [event["action"] for event in self.store.get_audit_events(limit=20)]

        self.assertIn("recent", actions)
        self.assertNotIn("old", actions)


if __name__ == "__main__":
    unittest.main()


class CreatorOrcidRequiredTests(unittest.TestCase):
    """Publishing identity comes from the person publishing: there is no server default."""

    def test_orcid_resolution_has_no_server_default(self):
        from app.services import orcid as orcid_service

        with patch.object(core_config.settings, "nanopub_orcid_id", "0009-0006-1978-4302"):
            for missing in (None, ""):
                with self.subTest(value=missing), self.assertRaisesRegex(RuntimeError, "ORCID is required"):
                    orcid_service.resolve_creator_metadata(missing)

    def test_supplied_orcid_is_normalized_and_resolved(self):
        from app.services import orcid as orcid_service

        with patch.object(orcid_service, "lookup_orcid_display_name", return_value="Test Creator"):
            for supplied in ("0000-0002-1825-0097", "http://orcid.org/0000-0002-1825-0097"):
                with self.subTest(supplied=supplied):
                    self.assertEqual(
                        orcid_service.resolve_creator_metadata(supplied),
                        ("https://orcid.org/0000-0002-1825-0097", "Test Creator"),
                    )

    def test_a_name_lookup_tells_no_answer_from_no_name_and_remembers_only_a_name(self):
        import requests

        from app.services import orcid as orcid_service

        def answer(status: int, body: bytes) -> requests.Response:
            response = requests.Response()
            response.status_code, response._content = status, body
            response.headers["Content-Type"] = "application/json"
            return response

        session = MagicMock()
        session.get.side_effect = [requests.Timeout("ORCID did not answer"), answer(503, b"{}"), answer(200, b"{}"),
                                   answer(200, b'{"name": "Test Creator"}')]
        orcid = "0000-0002-1825-0097"
        with patch.object(orcid_service, "get_http_session", return_value=session), \
                patch.dict(orcid_service._orcid_name_cache, clear=True):
            for _ in range(2):  # ORCID's outage, not an answer
                with self.assertRaises(orcid_service.OrcidUnavailable):
                    orcid_service.lookup_orcid_display_name(orcid)
            self.assertIsNone(orcid_service.lookup_orcid_display_name(orcid))  # no public name yet
            for _ in range(2):  # made public, it counts at the next try, then is remembered
                self.assertEqual(orcid_service.lookup_orcid_display_name(orcid), "Test Creator")
        self.assertEqual(session.get.call_count, 4)

    def test_a_creator_that_is_not_an_orcid_id_is_refused_before_any_lookup(self):
        from app.services import orcid as orcid_service

        with patch.object(orcid_service, "lookup_orcid_display_name", return_value="A page title") as lookup:
            for wrong in ("https://example.org/me", "0000-0002-1825-0098"):
                with self.subTest(value=wrong), self.assertRaises(RuntimeError):
                    orcid_service.resolve_creator_metadata(wrong)
        lookup.assert_not_called()

    def test_publish_and_retract_requests_require_an_orcid(self):
        from pydantic import ValidationError
        from app.schemas.requests import PublishNanopubRequest, RetractNanopubRequest

        for model, fields in (
            (PublishNanopubRequest, {"ttl": "x"}),
            (RetractNanopubRequest, {"nanopub_uri": "x"}),
        ):
            for extra in ({}, {"creator_orcid_id": ""}):
                with self.subTest(model=model.__name__, extra=extra), self.assertRaises(ValidationError):
                    model(**fields, **extra)

    def test_publish_and_retract_requests_refuse_a_creator_that_is_not_an_orcid_id(self):
        from pydantic import ValidationError
        from app.schemas.requests import PublishNanopubRequest, RetractNanopubRequest, RetractOwnRequest

        for model, fields in (
            (PublishNanopubRequest, {"ttl": "x"}),
            (RetractOwnRequest, {}),
            (RetractNanopubRequest, {"nanopub_uri": "x"}),
        ):
            for wrong in ("https://example.org/me", "0000-0002-1825-0098"):
                with self.subTest(model=model.__name__, value=wrong), self.assertRaises(ValidationError):
                    model(**fields, creator_orcid_id=wrong)
            # A valid iD stays as sent, so the audit log shows what the caller gave.
            self.assertEqual(model(**fields, creator_orcid_id="0000-0002-1825-0097").creator_orcid_id, "0000-0002-1825-0097")
