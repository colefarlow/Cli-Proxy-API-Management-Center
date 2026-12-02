"""Runs over existing SSH; the management key stays on the selected proxy host."""
import base64
import datetime
import json
import pathlib
import subprocess
import sys
import urllib.error
import urllib.request

HELPER_STATUSES = {"updated", "unchanged", "skipped", "not_needed", "dry_run"}
HELPER_REASONS = {
    "quota_read_failed", "incomplete_weekly_window", "invalid_weekly_utilization",
    "invalid_weekly_reset", "stale_or_naive_weekly_reset", "work_credential_unavailable",
    "invalid_reserve_roles", "reserve_roles_unavailable", "reserve_proof_write_failed",
    "priority_write_failed", "priority_write_failed_rollback_incomplete",
}


def response(status, headers, body):
    return {"status": status, "headers": headers, "body": base64.b64encode(body).decode()}


def main():
    payload = json.load(sys.stdin)
    path = payload["path"]
    method = payload["method"]
    if not (path.startswith("/v8/management/") or (path == "/v1/models" and method == "GET")) or "://" in path or ".." in path:
        raise ValueError("invalid request")
    if method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
        raise ValueError("invalid method")
    if path == "/v8/management/atelier/status" and method == "GET":
        enabled = subprocess.run(["systemctl", "--user", "is-active", "--quiet", "cliproxy-priority.timer"]).returncode == 0
        journal = subprocess.run(["journalctl", "--user", "-u", "cliproxy-priority.service", "-n", "30", "-o", "json", "--no-pager"], capture_output=True, text=True, timeout=5)
        last_run = last_status = last_reason = None
        for line in journal.stdout.splitlines():
            try:
                entry = json.loads(line)
                summary = json.loads(entry.get("MESSAGE", ""))
                if not isinstance(summary, dict) or "status" not in summary:
                    continue
            except (AttributeError, ValueError, KeyError, TypeError):
                continue
            # A later summary with an unknown status invalidates any earlier success.
            last_run = last_status = last_reason = None
            try:
                last_run = datetime.datetime.fromtimestamp(int(entry["__REALTIME_TIMESTAMP"]) / 1e6, datetime.timezone.utc).isoformat()
            except (ValueError, KeyError, TypeError, OverflowError):
                continue
            status = summary["status"]
            if isinstance(status, str) and status in HELPER_STATUSES:
                last_status = status
                reason = summary.get("reason")
                last_reason = reason if isinstance(reason, str) and reason in HELPER_REASONS else None
        return response(200, {"content-type": "application/json"}, json.dumps({
            "enabled": enabled, "lastRun": last_run, "lastStatus": last_status, "lastReason": last_reason,
        }).encode())
    keys = json.loads((pathlib.Path.home() / ".config/cliproxyapi/client-keys.json").read_text())
    headers = {name: value for name, value in payload.get("headers", {}).items() if name.lower() in ("content-type", "accept")}
    headers["Authorization"] = "Bearer " + keys["proxy_api_key" if path == "/v1/models" else "management_api_key"]
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None
    request = urllib.request.Request("http://127.0.0.1:8317" + path, data=base64.b64decode(payload["body"]) if payload.get("body") else None, headers=headers, method=method)
    try:
        result = urllib.request.build_opener(NoRedirect).open(request, timeout=60)
    except urllib.error.HTTPError as error:
        result = error
    with result:
        return response(result.status, {name.lower(): value for name, value in result.headers.items()}, result.read())


if __name__ == "__main__":
    try:
        print(json.dumps(main()))
    except Exception:
        sys.exit(1)
