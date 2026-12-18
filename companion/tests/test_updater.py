import hashlib
import io
import json
import os
from pathlib import Path
import zipfile
import pytest

from subpulse_companion.updater import (
    UpdaterError,
    apply_staged_update,
    compute_chromium_extension_id,
    discover_extension_dir,
    extract_chrome_extension_id,
    is_trusted_release_url,
    parse_sha256sums,
    perform_verified_extension_update,
    safe_extract_extension_zip,
)


def _write_subpulse_dir(target: Path, version: str = "1.1.0", extra_files: dict[str, str] | None = None) -> Path:
    target.mkdir(parents=True, exist_ok=True)
    manifest = {
        "manifest_version": 3,
        "name": "SubPulse",
        "version": version,
    }
    (target / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (target / "background.js").write_text(f"// bg {version}", encoding="utf-8")
    (target / "popup.html").write_text("<html>popup</html>", encoding="utf-8")
    (target / "options.html").write_text("<html>options</html>", encoding="utf-8")
    for rel, content in (extra_files or {}).items():
        dest = target / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8")
    return target


def _build_zip_bytes(entries: dict[str, bytes | str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


def test_extract_chrome_extension_id_enforces_strict_32_char_a_to_p_origin():
    valid_id = "a" * 32
    assert extract_chrome_extension_id(f"chrome-extension://{valid_id}") == valid_id
    assert extract_chrome_extension_id(f"chrome-extension://{valid_id}/") is None
    assert extract_chrome_extension_id("chrome-extension://abcdefghijklmnop") is None
    assert extract_chrome_extension_id("chrome-extension://" + "q" * 32) is None
    assert extract_chrome_extension_id("https://example.com") is None
    assert extract_chrome_extension_id(None) is None


def test_discover_extension_dir_reads_chromium_preferences_and_ignores_webstore_cache(tmp_path: Path):
    ext_id = "b" * 32
    unpacked_dir = _write_subpulse_dir(tmp_path / "my-unpacked-subpulse", version="1.1.0")

    # Simulate Chrome User Data with a Web Store relative entry in Profile 1 (must be ignored)
    # and an unpacked absolute entry in Default/Secure Preferences (must be matched).
    user_data = tmp_path / "ChromeUserData"
    default_profile = user_data / "Default"
    default_profile.mkdir(parents=True)
    (default_profile / "Secure Preferences").write_text(
        json.dumps(
            {
                "extensions": {
                    "settings": {
                        ext_id: {
                            "path": str(unpacked_dir),
                            "location": 4,
                        }
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    store_profile = user_data / "Profile 1"
    store_ext_dir = _write_subpulse_dir(store_profile / "Extensions" / ext_id / "1.1.0_0")
    store_profile.mkdir(parents=True, exist_ok=True)
    (store_profile / "Preferences").write_text(
        json.dumps(
            {
                "extensions": {
                    "settings": {
                        ext_id: {
                            "path": str(store_ext_dir),
                            "location": 1,
                        }
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    discovered = discover_extension_dir(
        ext_id,
        profile_roots=[user_data],
        fallback_dirs=[],
    )
    assert discovered == unpacked_dir.resolve()


def test_discover_extension_dir_matches_fallback_dir_via_chromium_path_hash(tmp_path: Path):
    dist_dir = _write_subpulse_dir(tmp_path / "repo" / "extension" / "dist", version="1.1.0")
    expected_id = compute_chromium_extension_id(dist_dir)
    assert len(expected_id) == 32
    assert set(expected_id).issubset(set("abcdefghijklmnop"))

    discovered = discover_extension_dir(
        expected_id,
        profile_roots=[],
        fallback_dirs=[dist_dir],
    )
    assert discovered == dist_dir.resolve()


def test_discover_extension_dir_fails_closed_on_invalid_manifest_or_ambiguous_dirs(tmp_path: Path):
    ext_id = "c" * 32

    # 1. Wrong extension name in manifest.json
    other_ext = tmp_path / "other-ext"
    other_ext.mkdir()
    (other_ext / "manifest.json").write_text(
        json.dumps({"manifest_version": 3, "name": "NotSubPulse", "version": "1.0.0"}),
        encoding="utf-8",
    )
    with pytest.raises(UpdaterError) as invalid_err:
        discover_extension_dir(ext_id, explicit_dir=other_ext)
    assert invalid_err.value.code == "INVALID_TARGET_DIR"

    # 2. Ambiguous distinct valid directories in two profiles
    dir_a = _write_subpulse_dir(tmp_path / "copy-a", version="1.1.0")
    dir_b = _write_subpulse_dir(tmp_path / "copy-b", version="1.1.0")
    user_data = tmp_path / "ChromeAmbiguous"
    for prof_name, target in (("Default", dir_a), ("Profile 1", dir_b)):
        prof_dir = user_data / prof_name
        prof_dir.mkdir(parents=True)
        (prof_dir / "Preferences").write_text(
            json.dumps({"extensions": {"settings": {ext_id: {"path": str(target)}}}}),
            encoding="utf-8",
        )

    with pytest.raises(UpdaterError) as amb_err:
        discover_extension_dir(ext_id, profile_roots=[user_data], fallback_dirs=[])
    assert amb_err.value.code == "AMBIGUOUS_EXTENSION_DIR"


def test_trusted_url_checksum_and_zip_slip_guards(tmp_path: Path):
    assert is_trusted_release_url(
        "https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip"
    )
    assert is_trusted_release_url(
        "https://objects.githubusercontent.com/github-production-release-asset-123/asset",
        allow_asset_cdn=True,
    )
    assert not is_trusted_release_url(
        "http://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip"
    )
    assert not is_trusted_release_url(
        "https://github.com/attacker/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip"
    )
    assert not is_trusted_release_url(
        "https://github.com/Thanhh2615/subpulse/releases/%2e%2e/%2e%2e/evil/repo/releases/download/v1.2.0/x.zip"
    )
    assert not is_trusted_release_url(
        "https://github.com:abc/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip"
    )
    assert not is_trusted_release_url(
        "https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0\\..\\evil.zip"
    )

    digest = "a" * 64
    assert (
        parse_sha256sums(f"{digest}  subpulse-extension-v1.2.0.zip\n", "subpulse-extension-v1.2.0.zip")
        == digest
    )
    assert parse_sha256sums("deadbeef  other.zip\n", "subpulse-extension-v1.2.0.zip") is None

    # Zip-slip attempt must be rejected
    evil_zip = _build_zip_bytes({"../escaped.txt": "pwned"})
    with pytest.raises(UpdaterError) as slip_err:
        safe_extract_extension_zip(evil_zip, tmp_path / "staging", expected_version="1.2.0")
    assert slip_err.value.code == "INVALID_ARCHIVE"


def test_apply_staged_update_replaces_files_cleans_stale_and_rolls_back_on_error(tmp_path: Path):
    target_dir = _write_subpulse_dir(
        tmp_path / "installed",
        version="1.1.0",
        extra_files={"old-only.js": "// obsolete", "icons/icon-16.png": "old-icon"},
    )
    staging_dir = _write_subpulse_dir(
        tmp_path / "staging-ok",
        version="1.2.0",
        extra_files={"icons/icon-16.png": "new-icon", "new-file.js": "// added"},
    )

    apply_staged_update(staging_dir, target_dir)
    assert json.loads((target_dir / "manifest.json").read_text(encoding="utf-8"))["version"] == "1.2.0"
    assert (target_dir / "new-file.js").read_text(encoding="utf-8") == "// added"
    assert (target_dir / "icons/icon-16.png").read_text(encoding="utf-8") == "new-icon"
    assert not (target_dir / "old-only.js").exists()

    # Now simulate a mid-install I/O failure when upgrading to 1.3.0 -> must rollback cleanly to 1.2.0
    staging_fail = _write_subpulse_dir(
        tmp_path / "staging-fail",
        version="1.3.0",
        extra_files={"crash-trigger.js": "// fail"},
    )
    real_copy = os.replace

    def flaky_copy(src: Path, dst: Path) -> None:
        if dst.name == "crash-trigger.js":
            raise OSError("Simulated disk write error")
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(src.read_bytes())

    with pytest.raises(UpdaterError) as rb_err:
        apply_staged_update(staging_fail, target_dir, copy_file_fn=flaky_copy)
    assert rb_err.value.code == "INSTALL_FAILED_ROLLED_BACK"
    assert json.loads((target_dir / "manifest.json").read_text(encoding="utf-8"))["version"] == "1.2.0"
    assert (target_dir / "new-file.js").read_text(encoding="utf-8") == "// added"
    assert not (target_dir / "crash-trigger.js").exists()
    assert real_copy is os.replace


def test_perform_verified_extension_update_verifies_sha256_and_streams_stages(tmp_path: Path):
    target_dir = _write_subpulse_dir(tmp_path / "subpulse-ext", version="1.1.0")
    ext_id = compute_chromium_extension_id(target_dir)

    zip_bytes = _build_zip_bytes(
        {
            "manifest.json": json.dumps(
                {"manifest_version": 3, "name": "SubPulse", "version": "1.2.0"}
            ),
            "background.js": "// bg 1.2.0",
            "popup.html": "<html>popup 1.2.0</html>",
            "options.html": "<html>options 1.2.0</html>",
        }
    )
    zip_sha = hashlib.sha256(zip_bytes).hexdigest()
    zip_url = "https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/subpulse-extension-v1.2.0.zip"
    sums_url = "https://github.com/Thanhh2615/subpulse/releases/download/v1.2.0/SHA256SUMS.txt"
    api_payload = json.dumps(
        {
            "tag_name": "v1.2.0",
            "draft": False,
            "prerelease": False,
            "assets": [
                {"name": "subpulse-extension-v1.2.0.zip", "browser_download_url": zip_url},
                {"name": "SHA256SUMS.txt", "browser_download_url": sums_url},
            ],
        }
    ).encode("utf-8")

    # 1. Tampered SHA-256 must fail closed without touching target_dir
    def bad_fetcher(url: str, max_bytes: int) -> bytes:
        if "api.github.com" in url:
            return api_payload
        if url == sums_url:
            return f"{'0' * 64}  subpulse-extension-v1.2.0.zip\n".encode("utf-8")
        if url == zip_url:
            return zip_bytes
        raise AssertionError(f"Unexpected URL: {url}")

    with pytest.raises(UpdaterError) as hash_err:
        perform_verified_extension_update(
            extension_id=ext_id,
            profile_roots=[],
            fallback_dirs=[target_dir],
            fetch_bytes_fn=bad_fetcher,
        )
    assert hash_err.value.code == "CHECKSUM_MISMATCH"
    assert json.loads((target_dir / "manifest.json").read_text(encoding="utf-8"))["version"] == "1.1.0"

    # 2. Valid SHA-256 installs 1.2.0 and emits all progress stages
    stages: list[str] = []

    def good_fetcher(url: str, max_bytes: int) -> bytes:
        if "api.github.com" in url:
            return api_payload
        if url == sums_url:
            return f"{zip_sha}  subpulse-extension-v1.2.0.zip\n".encode("utf-8")
        if url == zip_url:
            return zip_bytes
        raise AssertionError(f"Unexpected URL: {url}")

    result = perform_verified_extension_update(
        extension_id=ext_id,
        profile_roots=[],
        fallback_dirs=[target_dir],
        fetch_bytes_fn=good_fetcher,
        on_progress=lambda stage, _detail: stages.append(stage),
    )
    assert result.version == "1.2.0"
    assert stages == ["locating", "downloading", "verifying", "installing"]
    assert json.loads((target_dir / "manifest.json").read_text(encoding="utf-8"))["version"] == "1.2.0"

    # 3. Installed == latest (e.g. retry after Popup closed mid-update) succeeds without re-downloading zip
    fetched_urls_equal: list[str] = []

    def equal_fetcher(url: str, max_bytes: int) -> bytes:
        fetched_urls_equal.append(url)
        if "api.github.com" in url:
            return api_payload
        raise AssertionError(f"Should not download assets when already at v1.2.0: {url}")

    eq_result = perform_verified_extension_update(
        extension_id=ext_id,
        profile_roots=[],
        fallback_dirs=[target_dir],
        fetch_bytes_fn=equal_fetcher,
    )
    assert eq_result.version == "1.2.0"
    assert len(fetched_urls_equal) == 1

    # 4. Installed > latest (dev build 1.3.0 vs GitHub 1.2.0) fails closed with ALREADY_UP_TO_DATE
    _write_subpulse_dir(target_dir, version="1.3.0")
    with pytest.raises(UpdaterError) as downgrade_err:
        perform_verified_extension_update(
            extension_id=ext_id,
            profile_roots=[],
            fallback_dirs=[target_dir],
            fetch_bytes_fn=equal_fetcher,
        )
    assert downgrade_err.value.code == "ALREADY_UP_TO_DATE"
    assert json.loads((target_dir / "manifest.json").read_text(encoding="utf-8"))["version"] == "1.3.0"
