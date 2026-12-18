from dataclasses import dataclass
import hashlib
import hmac
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tempfile
from typing import Callable, Optional
import urllib.error
import urllib.parse
import urllib.request
import zipfile

from . import __version__

GITHUB_LATEST_RELEASE_API_URL = (
    "https://api.github.com/repos/Thanhh2615/subpulse/releases/latest"
)
_GITHUB_API_RELEASE_PATH = "/repos/thanhh2615/subpulse/releases/latest"
_GITHUB_REPO_RELEASE_PREFIX = "/thanhh2615/subpulse/releases/"
_TRUSTED_ASSET_CDN_HOSTS = frozenset(
    {
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    }
)
_CHROME_EXT_ID_RE = re.compile(r"^[a-p]{32}$")
_SEMVER_RE = re.compile(
    r"^[vV]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$"
)
_HEX_TO_CHROME_ALPHA = str.maketrans("0123456789abcdef", "abcdefghijklmnop")

MAX_API_JSON_BYTES = 512 * 1024
MAX_CHECKSUM_BYTES = 64 * 1024
MAX_ZIP_BYTES = 25 * 1024 * 1024
MAX_EXTRACTED_BYTES = 50 * 1024 * 1024
MAX_ZIP_ENTRIES = 500
FETCH_TIMEOUT_SECONDS = 20.0
_REQUIRED_CORE_FILES = ("manifest.json", "background.js", "popup.html", "options.html")

ProgressCallback = Callable[[str, str], None]
FetchBytesFn = Callable[[str, int], bytes]
CopyFileFn = Callable[[Path, Path], None]


class UpdaterError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class UpdateResult:
    version: str
    target_dir: str


def extract_chrome_extension_id(origin: Optional[str]) -> Optional[str]:
    if not origin or not isinstance(origin, str):
        return None
    prefix = "chrome-extension://"
    if not origin.startswith(prefix):
        return None
    candidate = origin[len(prefix) :]
    if _CHROME_EXT_ID_RE.fullmatch(candidate):
        return candidate
    return None


def _normalize_windows_path_for_chromium_hash(path_str: str) -> str:
    norm = os.path.normpath(path_str)
    if len(norm) >= 2 and norm[1] == ":" and norm[0].isalpha():
        norm = norm[0].upper() + norm[1:]
    return norm


def _hash_bytes_to_extension_id(raw: bytes) -> str:
    digest_hex = hashlib.sha256(raw).hexdigest()[:32]
    return digest_hex.translate(_HEX_TO_CHROME_ALPHA)


def compute_chromium_extension_id(path: Path) -> str:
    resolved = str(path.resolve())
    if os.name == "nt":
        win_norm = _normalize_windows_path_for_chromium_hash(resolved)
        return _hash_bytes_to_extension_id(win_norm.encode("utf-16le"))
    return _hash_bytes_to_extension_id(resolved.encode("utf-8"))


def compute_candidate_extension_ids(path: Path) -> set[str]:
    resolved = str(path.resolve())
    ids: set[str] = {
        _hash_bytes_to_extension_id(resolved.encode("utf-8")),
        _hash_bytes_to_extension_id(
            _normalize_windows_path_for_chromium_hash(resolved).encode("utf-16le")
        ),
    }
    if os.name == "nt":
        win_lower = resolved[0].lower() + resolved[1:] if len(resolved) >= 2 and resolved[1] == ":" else resolved
        ids.add(_hash_bytes_to_extension_id(win_lower.encode("utf-16le")))
    return ids


def _is_inside_webstore_extensions_dir(path: Path, extension_id: Optional[str] = None) -> bool:
    parts = [part.lower() for part in path.resolve().parts]
    target_id = extension_id.lower() if extension_id else None
    for idx, part in enumerate(parts[:-1]):
        if part == "extensions":
            next_part = parts[idx + 1]
            if target_id is None and _CHROME_EXT_ID_RE.fullmatch(next_part):
                return True
            if target_id is not None and next_part == target_id:
                return True
    return False


def validate_subpulse_extension_dir(
    target: Path, *, extension_id: Optional[str] = None
) -> Path:
    if not target.exists() or not target.is_dir() or target.is_symlink():
        raise UpdaterError(
            "INVALID_TARGET_DIR",
            "Target extension directory does not exist or is not a safe directory.",
        )
    resolved = target.resolve()
    if _is_inside_webstore_extensions_dir(resolved, extension_id=extension_id):
        raise UpdaterError(
            "INVALID_TARGET_DIR",
            "Refusing to modify Chrome Web Store managed Extensions directory.",
        )
    manifest_path = resolved / "manifest.json"
    if not manifest_path.exists() or not manifest_path.is_file() or manifest_path.is_symlink():
        raise UpdaterError(
            "INVALID_TARGET_DIR",
            "Target directory is missing a valid manifest.json.",
        )
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise UpdaterError(
            "INVALID_TARGET_DIR",
            f"Unable to parse target manifest.json: {exc}",
        ) from exc

    if (
        not isinstance(manifest, dict)
        or manifest.get("manifest_version") != 3
        or manifest.get("name") != "SubPulse"
        or not isinstance(manifest.get("version"), str)
        or not manifest["version"].strip()
    ):
        raise UpdaterError(
            "INVALID_TARGET_DIR",
            "Target manifest.json does not belong to SubPulse MV3 extension.",
        )
    return resolved


def default_chromium_profile_roots() -> list[Path]:
    roots: list[Path] = []
    if sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA")
        if local_app_data:
            base = Path(local_app_data)
            candidates = (
                base / "Google" / "Chrome" / "User Data",
                base / "Google" / "Chrome Beta" / "User Data",
                base / "Google" / "Chrome SxS" / "User Data",
                base / "Microsoft" / "Edge" / "User Data",
                base / "BraveSoftware" / "Brave-Browser" / "User Data",
                base / "CocCoc" / "Browser" / "User Data",
                base / "Chromium" / "User Data",
                base / "Vivaldi" / "User Data",
            )
            roots.extend(path for path in candidates if path.is_dir())
        app_data = os.environ.get("APPDATA")
        if app_data:
            opera = Path(app_data) / "Opera Software" / "Opera Stable"
            if opera.is_dir():
                roots.append(opera)
    elif sys.platform == "darwin":
        app_support = Path.home() / "Library" / "Application Support"
        candidates = (
            app_support / "Google" / "Chrome",
            app_support / "Microsoft Edge",
            app_support / "BraveSoftware" / "Brave-Browser",
            app_support / "Chromium",
            app_support / "Vivaldi",
        )
        roots.extend(path for path in candidates if path.is_dir())
    else:
        config_home = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
        candidates = (
            config_home / "google-chrome",
            config_home / "chromium",
            config_home / "microsoft-edge",
            config_home / "BraveSoftware" / "Brave-Browser",
            config_home / "vivaldi",
        )
        roots.extend(path for path in candidates if path.is_dir())
    return roots


def default_fallback_extension_dirs() -> list[Path]:
    repo_root = Path(__file__).resolve().parents[2]
    dist_dir = repo_root / "extension" / "dist"
    return [dist_dir] if dist_dir.is_dir() else []


def _iter_profile_dirs(user_data_root: Path) -> list[Path]:
    if not user_data_root.is_dir():
        return []
    found: dict[str, Path] = {}

    def _add(path: Path) -> None:
        if path.is_dir() and not path.is_symlink():
            key = os.path.normcase(str(path.resolve()))
            found[key] = path

    if (user_data_root / "Preferences").is_file() or (user_data_root / "Secure Preferences").is_file():
        _add(user_data_root)

    local_state = user_data_root / "Local State"
    if local_state.is_file():
        try:
            parsed = json.loads(local_state.read_text(encoding="utf-8"))
            info_cache = parsed.get("profile", {}).get("info_cache", {})
            if isinstance(info_cache, dict):
                for prof_name in info_cache.keys():
                    if isinstance(prof_name, str) and prof_name.strip():
                        _add(user_data_root / prof_name)
        except (OSError, json.JSONDecodeError):
            pass

    _add(user_data_root / "Default")
    try:
        for entry in user_data_root.iterdir():
            if entry.is_dir() and (
                entry.name == "Default" or entry.name.startswith("Profile ")
            ):
                _add(entry)
    except OSError:
        pass
    return list(found.values())


def _extract_unpacked_path_from_prefs(prefs_file: Path, extension_id: str) -> Optional[Path]:
    if not prefs_file.is_file() or prefs_file.is_symlink():
        return None
    try:
        data = json.loads(prefs_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    extensions = data.get("extensions")
    if not isinstance(extensions, dict):
        return None
    settings = extensions.get("settings")
    if not isinstance(settings, dict):
        return None
    entry = settings.get(extension_id)
    if not isinstance(entry, dict):
        return None
    raw_path = entry.get("path")
    if not isinstance(raw_path, str) or not raw_path.strip():
        return None
    if not os.path.isabs(raw_path.strip()):
        return None
    candidate = Path(raw_path.strip())
    if _is_inside_webstore_extensions_dir(candidate, extension_id=extension_id):
        return None
    return candidate


def discover_extension_dir(
    extension_id: str,
    *,
    explicit_dir: Optional[Path] = None,
    profile_roots: Optional[list[Path]] = None,
    fallback_dirs: Optional[list[Path]] = None,
) -> Path:
    if not _CHROME_EXT_ID_RE.fullmatch(extension_id):
        raise UpdaterError("INVALID_EXTENSION_ID", "Invalid Chrome extension identifier.")

    if explicit_dir is not None:
        return validate_subpulse_extension_dir(explicit_dir, extension_id=extension_id)

    roots = default_chromium_profile_roots() if profile_roots is None else profile_roots
    matched: dict[str, Path] = {}
    for root in roots:
        for prof_dir in _iter_profile_dirs(root):
            for pref_name in ("Secure Preferences", "Preferences"):
                candidate = _extract_unpacked_path_from_prefs(
                    prof_dir / pref_name, extension_id
                )
                if candidate is None:
                    continue
                try:
                    valid = validate_subpulse_extension_dir(
                        candidate, extension_id=extension_id
                    )
                except UpdaterError:
                    continue
                matched[os.path.normcase(str(valid))] = valid

    if len(matched) == 1:
        return next(iter(matched.values()))
    if len(matched) > 1:
        raise UpdaterError(
            "AMBIGUOUS_EXTENSION_DIR",
            "Multiple distinct SubPulse extension directories matched this extension ID. "
            "Restart Companion with --extension-dir to select the active folder explicitly.",
        )

    fallbacks = default_fallback_extension_dirs() if fallback_dirs is None else fallback_dirs
    for cand in fallbacks:
        try:
            valid = validate_subpulse_extension_dir(cand, extension_id=extension_id)
        except UpdaterError:
            continue
        if extension_id in compute_candidate_extension_ids(valid):
            matched[os.path.normcase(str(valid))] = valid

    if len(matched) == 1:
        return next(iter(matched.values()))
    if len(matched) > 1:
        raise UpdaterError(
            "AMBIGUOUS_EXTENSION_DIR",
            "Multiple fallback SubPulse directories matched this extension ID.",
        )

    raise UpdaterError(
        "EXTENSION_DIR_NOT_FOUND",
        "Could not auto-detect the unpacked SubPulse folder from browser profiles. "
        "Download the ZIP manually or restart Companion with --extension-dir <folder>.",
    )


def _parse_semver_tuple(raw: str) -> Optional[tuple[int, int, int, tuple[str, ...]]]:
    match = re.fullmatch(
        r"^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$",
        raw.strip(),
    )
    if not match:
        return None
    prerelease = tuple(p for p in (match.group(4) or "").split(".") if p)
    return int(match.group(1)), int(match.group(2)), int(match.group(3)), prerelease


def _compare_prerelease_ident(left: str, right: str) -> int:
    if left == right:
        return 0
    left_num = left.isdigit()
    right_num = right.isdigit()
    if left_num and right_num:
        return 1 if int(left) > int(right) else -1
    if left_num != right_num:
        return -1 if left_num else 1
    return 1 if left > right else -1


def compare_semver(left_raw: str, right_raw: str) -> int:
    left = _parse_semver_tuple(left_raw)
    right = _parse_semver_tuple(right_raw)
    if left is None or right is None:
        return 0
    if left[:3] != right[:3]:
        return 1 if left[:3] > right[:3] else -1
    l_pre, r_pre = left[3], right[3]
    if not l_pre and not r_pre:
        return 0
    if not l_pre:
        return 1
    if not r_pre:
        return -1
    for l_part, r_part in zip(l_pre, r_pre):
        cmp = _compare_prerelease_ident(l_part, r_part)
        if cmp != 0:
            return cmp
    if len(l_pre) == len(r_pre):
        return 0
    return 1 if len(l_pre) > len(r_pre) else -1


def is_trusted_release_url(
    url: str, *, allow_api: bool = False, allow_asset_cdn: bool = False
) -> bool:
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urllib.parse.urlsplit(url.strip())
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme != "https":
        return False
    if parsed.username or parsed.password or port is not None:
        return False
    raw_path = parsed.path
    unquoted_once = urllib.parse.unquote(raw_path)
    unquoted_twice = urllib.parse.unquote(unquoted_once)
    for candidate_path in (raw_path, unquoted_once, unquoted_twice):
        if "\\" in candidate_path:
            return False
        if any(seg == ".." for seg in candidate_path.split("/")):
            return False
    host = (parsed.hostname or "").lower()
    path_lower = raw_path.lower()
    if allow_api and host == "api.github.com":
        return path_lower == _GITHUB_API_RELEASE_PATH
    if host == "github.com":
        return path_lower.startswith(_GITHUB_REPO_RELEASE_PREFIX)
    if allow_asset_cdn and host in _TRUSTED_ASSET_CDN_HOSTS:
        return len(raw_path) > 1
    return False


class _TrustedRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not is_trusted_release_url(newurl, allow_asset_cdn=True):
            raise UpdaterError(
                "UNTRUSTED_REDIRECT",
                f"Blocked redirect to untrusted host while downloading update.",
            )
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_trusted_release_bytes(url: str, max_bytes: int) -> bytes:
    allow_api = url == GITHUB_LATEST_RELEASE_API_URL
    if not is_trusted_release_url(url, allow_api=allow_api, allow_asset_cdn=False):
        raise UpdaterError("UNTRUSTED_URL", "Refused to fetch from untrusted release URL.")

    opener = urllib.request.build_opener(_TrustedRedirectHandler())
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json" if allow_api else "*/*",
            "User-Agent": f"SubPulse-Companion/{__version__}",
        },
        method="GET",
    )
    try:
        with opener.open(req, timeout=FETCH_TIMEOUT_SECONDS) as resp:
            final_url = resp.geturl()
            if not is_trusted_release_url(
                final_url, allow_api=allow_api, allow_asset_cdn=True
            ):
                raise UpdaterError(
                    "UNTRUSTED_REDIRECT",
                    "Final download URL is outside trusted GitHub hosts.",
                )
            data = resp.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise UpdaterError(
                    "DOWNLOAD_TOO_LARGE",
                    "Release asset exceeds maximum allowed size.",
                )
            return data
    except UpdaterError:
        raise
    except urllib.error.HTTPError as exc:
        raise UpdaterError(
            "DOWNLOAD_FAILED",
            f"GitHub release request failed with HTTP {exc.code}.",
        ) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise UpdaterError(
            "DOWNLOAD_FAILED",
            f"Network error while downloading release: {exc}",
        ) from exc


def parse_sha256sums(sums_text: str, asset_name: str) -> Optional[str]:
    for raw_line in sums_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        digest, name = parts[0].lower(), parts[1].strip()
        if name.startswith("*"):
            name = name[1:]
        if name == asset_name and re.fullmatch(r"[0-9a-f]{64}", digest):
            return digest
    return None


def _is_zip_symlink(info: zipfile.ZipInfo) -> bool:
    mode = (info.external_attr >> 16) & 0o170000
    return mode == 0o120000


def safe_extract_extension_zip(
    zip_bytes: bytes,
    staging_dir: Path,
    *,
    expected_version: Optional[str] = None,
) -> Path:
    staging_dir.mkdir(parents=True, exist_ok=True)
    staging_root = staging_dir.resolve()
    total_bytes = 0

    try:
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            infos = zf.infolist()
            if len(infos) == 0 or len(infos) > MAX_ZIP_ENTRIES:
                raise UpdaterError(
                    "INVALID_ARCHIVE",
                    "Release archive entry count is empty or exceeds safety limit.",
                )
            for info in infos:
                raw_name = info.filename
                if "\\" in raw_name or raw_name.startswith("/") or ":" in raw_name:
                    raise UpdaterError(
                        "INVALID_ARCHIVE",
                        "Release archive contains an unsafe file path.",
                    )
                if _is_zip_symlink(info):
                    raise UpdaterError(
                        "INVALID_ARCHIVE",
                        "Release archive contains unsupported symlink entries.",
                    )
                posix_path = PurePosixPath(raw_name)
                if posix_path.is_absolute() or ".." in posix_path.parts:
                    raise UpdaterError(
                        "INVALID_ARCHIVE",
                        "Release archive contains path traversal entry.",
                    )
                if info.is_dir():
                    continue
                if info.file_size > MAX_EXTRACTED_BYTES:
                    raise UpdaterError(
                        "INVALID_ARCHIVE",
                        "Release archive entry exceeds maximum size.",
                    )
                dest = (staging_root / Path(*posix_path.parts)).resolve()
                if not dest.is_relative_to(staging_root) or dest == staging_root:
                    raise UpdaterError(
                        "INVALID_ARCHIVE",
                        "Release archive entry escapes staging directory.",
                    )
                dest.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src_stream, dest.open("wb") as dst_stream:
                    while True:
                        chunk = src_stream.read(65536)
                        if not chunk:
                            break
                        total_bytes += len(chunk)
                        if total_bytes > MAX_EXTRACTED_BYTES:
                            raise UpdaterError(
                                "INVALID_ARCHIVE",
                                "Release archive uncompressed size exceeds safety limit.",
                            )
                        dst_stream.write(chunk)
    except UpdaterError:
        raise
    except (zipfile.BadZipFile, OSError) as exc:
        raise UpdaterError(
            "INVALID_ARCHIVE",
            f"Release archive is corrupted or unreadable: {exc}",
        ) from exc

    validate_subpulse_extension_dir(staging_root)
    for required_file in _REQUIRED_CORE_FILES:
        req_path = staging_root / required_file
        if not req_path.is_file():
            raise UpdaterError(
                "INVALID_ARCHIVE",
                f"Release archive is missing required file: {required_file}",
            )

    if expected_version is not None:
        manifest = json.loads((staging_root / "manifest.json").read_text(encoding="utf-8"))
        if str(manifest.get("version", "")).strip() != expected_version:
            raise UpdaterError(
                "VERSION_MISMATCH",
                "Extracted manifest.json version does not match release tag.",
            )
    return staging_root


def _list_relative_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        current_dir = Path(dirpath)
        for dirname in dirnames:
            sub = current_dir / dirname
            if sub.is_symlink():
                raise UpdaterError(
                    "INVALID_TARGET_DIR",
                    "Refusing to operate on directory containing symlinks.",
                )
        for filename in filenames:
            file_path = current_dir / filename
            if file_path.is_symlink():
                raise UpdaterError(
                    "INVALID_TARGET_DIR",
                    "Refusing to operate on directory containing symlinks.",
                )
            files.append(file_path.relative_to(root))
    files.sort()
    return files


def _default_copy_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".subpulse-tmp-", dir=str(dst.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as out_fp, src.open("rb") as in_fp:
            shutil.copyfileobj(in_fp, out_fp)
        os.replace(tmp_path, dst)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _prune_empty_dirs(root: Path) -> None:
    for dirpath, _dirnames, _filenames in os.walk(root, topdown=False, followlinks=False):
        current = Path(dirpath)
        if current == root:
            continue
        try:
            if not any(current.iterdir()):
                current.rmdir()
        except OSError:
            pass


def apply_staged_update(
    staging_dir: Path,
    target_dir: Path,
    *,
    copy_file_fn: Optional[CopyFileFn] = None,
) -> None:
    resolved_staging = validate_subpulse_extension_dir(staging_dir)
    resolved_target = validate_subpulse_extension_dir(target_dir)
    copier = copy_file_fn or _default_copy_file

    staging_files = _list_relative_files(resolved_staging)
    existing_files = _list_relative_files(resolved_target)

    with tempfile.TemporaryDirectory(prefix="subpulse-backup-") as backup_tmp:
        backup_root = Path(backup_tmp)
        for rel in existing_files:
            backup_dst = backup_root / rel
            backup_dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(resolved_target / rel, backup_dst)

        staging_set = set(staging_files)
        existing_set = set(existing_files)

        try:
            for rel in staging_files:
                copier(resolved_staging / rel, resolved_target / rel)
            for rel in existing_files:
                if rel not in staging_set:
                    stale_path = resolved_target / rel
                    if stale_path.exists():
                        stale_path.unlink()
            _prune_empty_dirs(resolved_target)
        except Exception as exc:
            # Roll back to backup snapshot
            try:
                for rel in staging_files:
                    if rel not in existing_set:
                        added = resolved_target / rel
                        if added.exists():
                            added.unlink()
                for rel in existing_files:
                    _default_copy_file(backup_root / rel, resolved_target / rel)
                _prune_empty_dirs(resolved_target)
            except Exception as rb_exc:
                raise UpdaterError(
                    "INSTALL_FAILED_ROLLBACK_ERROR",
                    f"Install failed ({exc}) and rollback encountered error ({rb_exc}).",
                ) from rb_exc
            raise UpdaterError(
                "INSTALL_FAILED_ROLLED_BACK",
                f"Failed to install update files; restored previous version cleanly ({exc}).",
            ) from exc


def _parse_release_assets(payload_bytes: bytes) -> tuple[str, str, str, str]:
    try:
        payload = json.loads(payload_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise UpdaterError("INVALID_RELEASE_METADATA", f"Invalid release JSON: {exc}") from exc

    if not isinstance(payload, dict) or payload.get("draft") or payload.get("prerelease"):
        raise UpdaterError(
            "INVALID_RELEASE_METADATA",
            "Latest GitHub release is unavailable or marked as draft/prerelease.",
        )

    tag_raw = str(payload.get("tag_name", "")).strip()
    match = _SEMVER_RE.fullmatch(tag_raw)
    if not match:
        raise UpdaterError("INVALID_RELEASE_METADATA", "Release tag is not valid SemVer.")
    version = match.group(1)

    assets = payload.get("assets")
    if not isinstance(assets, list):
        raise UpdaterError("INVALID_RELEASE_METADATA", "Release contains no assets.")

    expected_zip = f"subpulse-extension-v{version}.zip"
    zip_url = ""
    sums_url = ""
    for item in assets:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name", "")).strip()
        url = str(item.get("browser_download_url", "")).strip()
        if not is_trusted_release_url(url):
            continue
        if name == expected_zip:
            zip_url = url
        elif name == "SHA256SUMS.txt":
            sums_url = url

    if not zip_url or not sums_url:
        raise UpdaterError(
            "MISSING_RELEASE_ASSETS",
            f"Release v{version} is missing {expected_zip} or SHA256SUMS.txt.",
        )
    return version, expected_zip, zip_url, sums_url


def perform_verified_extension_update(
    *,
    extension_id: str,
    explicit_dir: Optional[Path] = None,
    profile_roots: Optional[list[Path]] = None,
    fallback_dirs: Optional[list[Path]] = None,
    fetch_bytes_fn: Optional[FetchBytesFn] = None,
    on_progress: Optional[ProgressCallback] = None,
) -> UpdateResult:
    emit = on_progress or (lambda _stage, _detail: None)
    fetcher = fetch_bytes_fn or fetch_trusted_release_bytes

    emit("locating", "Locating unpacked SubPulse extension directory")
    target_dir = discover_extension_dir(
        extension_id,
        explicit_dir=explicit_dir,
        profile_roots=profile_roots,
        fallback_dirs=fallback_dirs,
    )

    emit("downloading", "Fetching latest GitHub release metadata and verified package")
    api_bytes = fetcher(GITHUB_LATEST_RELEASE_API_URL, MAX_API_JSON_BYTES)
    version, zip_name, zip_url, sums_url = _parse_release_assets(api_bytes)

    installed_manifest = json.loads((target_dir / "manifest.json").read_text(encoding="utf-8"))
    installed_version = str(installed_manifest.get("version", "")).strip()
    version_cmp = compare_semver(installed_version, version)
    if version_cmp > 0:
        raise UpdaterError(
            "ALREADY_UP_TO_DATE",
            f"Installed version v{installed_version} is newer than release v{version}.",
        )
    if version_cmp == 0:
        return UpdateResult(version=version, target_dir=str(target_dir))

    sums_bytes = fetcher(sums_url, MAX_CHECKSUM_BYTES)
    zip_bytes = fetcher(zip_url, MAX_ZIP_BYTES)

    emit("verifying", f"Verifying SHA-256 checksum for {zip_name}")
    try:
        sums_text = sums_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise UpdaterError("INVALID_CHECKSUM", "SHA256SUMS.txt is not valid UTF-8.") from exc

    expected_sha256 = parse_sha256sums(sums_text, zip_name)
    if not expected_sha256:
        raise UpdaterError(
            "INVALID_CHECKSUM",
            f"SHA256SUMS.txt does not contain an entry for {zip_name}.",
        )
    actual_sha256 = hashlib.sha256(zip_bytes).hexdigest().lower()
    if not hmac.compare_digest(actual_sha256, expected_sha256):
        raise UpdaterError(
            "CHECKSUM_MISMATCH",
            f"SHA-256 verification failed for {zip_name}.",
        )

    emit("installing", f"Extracting and installing SubPulse v{version}")
    with tempfile.TemporaryDirectory(prefix="subpulse-stage-") as stage_tmp:
        staging_dir = safe_extract_extension_zip(
            zip_bytes,
            Path(stage_tmp) / "unpacked",
            expected_version=version,
        )
        apply_staged_update(staging_dir, target_dir)

    return UpdateResult(version=version, target_dir=str(target_dir))
