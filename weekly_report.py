#!/usr/bin/env python3
"""
Codeboard - Weekly Usage & AI Analytics Email Report.

Collects user, platform usage, and AI tutor analytics from MySQL and MongoDB
for both the trailing N-day window (default: 7 days) and all-time totals,
and sends a formatted HTML + plain-text report via Brevo.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

DEFAULT_BASE_DIR = Path(__file__).resolve().parent
DEFAULT_ENV_FILE = DEFAULT_BASE_DIR / ".env"
DEFAULT_DAYS = 7

AI_ACTION_LABELS: dict[str, str] = {
    "hint_ladder": "Hint Ladder (Error Diagnosis)",
    "hint_ladder_warning": "Hint Ladder (Warning Diagnosis)",
    "run_and_explain": "Run & Explain (Code Trace)",
    "run_and_explain_error": "Run & Explain (Error Mode)",
    "run_and_explain_warning": "Run & Explain (Warning Mode)",
    "predict_output": "Predict the Output",
    "quiz": "Quiz Me (Comprehension)",
    "quiz_evaluation": "Quiz Me (Answer Evaluation)",
    "explain_selected_line": "Explain Selected Line",
    "chat": "Socratic AI Chat",
}

COMPILER_ACTION_LABELS: dict[str, str] = {
    "compile": "Run / Compile",
    "test": "Unit Test",
    "run": "Direct Run",
}


def load_env_file(env_path: Path) -> dict[str, str]:
    """Parse KEY=VALUE pairs from a .env file without modifying process env."""
    values: dict[str, str] = {}
    if not env_path.is_file():
        return values
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        values[key] = val
    return values


def _resolve_compose_container(compose_file: Path, service: str, fallback: str) -> str:
    """Resolve the running container name for a Compose service, or return fallback."""
    if compose_file.is_file():
        try:
            proc = subprocess.run(
                [
                    "docker",
                    "compose",
                    "-f",
                    str(compose_file),
                    "ps",
                    "--format",
                    "{{.Name}}",
                    service,
                ],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if proc.returncode == 0:
                names = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
                if names:
                    return names[0]
        except Exception:
            pass
    return fallback


def get_config(env_path: Path) -> dict[str, str]:
    """Load effective runtime configuration from process env and .env file."""
    file_env = load_env_file(env_path)
    compose_file = env_path.resolve().parent / "docker-compose.yml"

    def pick(name: str, default: str = "") -> str:
        return os.environ.get(name) or file_env.get(name) or default

    mysql_container = pick("MYSQL_CONTAINER") or _resolve_compose_container(
        compose_file, "mysql", "codeboard_tau-mysql-1"
    )
    mongo_container = pick("MONGO_CONTAINER") or _resolve_compose_container(
        compose_file, "mongo", "codeboard_tau-mongo-1"
    )

    return {
        "mysql_container": mysql_container,
        "mysql_user": pick("MYSQL_USER", "codeboard"),
        "mysql_password": pick("MYSQL_PASSWORD", "codeboard_pass"),
        "mysql_database": pick("MYSQL_DATABASE", "codeboard"),
        "mongo_container": mongo_container,
        "mongo_database": pick("MONGO_DATABASE", "fullstack-dev"),
        "brevo_api_key": pick("BREVO_API_KEY", ""),
        "brevo_sender_email": pick("BREVO_SENDER_EMAIL", "noreply@example.com"),
        "brevo_sender_name": pick("BREVO_SENDER_NAME", "Codeboard"),
        "brevo_reply_to": pick("BREVO_REPLY_TO", "support@example.com"),
        "reply_to_name": pick("REPORT_REPLY_TO_NAME", "Codeboard Support"),
        "site_name": pick("REPORT_SITE_NAME", "Codeboard"),
        "site_domain": pick("REPORT_SITE_DOMAIN", ""),
        "report_recipient": pick("REPORT_RECIPIENT", ""),
    }


def run_command(
    cmd: list[str], *, stdin_text: str | None = None, timeout: int = 60
) -> str:
    """Execute a subprocess and raise a clear error if it fails."""
    proc = subprocess.run(
        cmd,
        input=stdin_text,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if proc.returncode != 0:
        stderr = (proc.stderr or "").strip()
        raise RuntimeError(
            f"Command failed (exit {proc.returncode}): {' '.join(cmd)}"
            + (f"\n{stderr}" if stderr else "")
        )
    return proc.stdout


def query_mysql_stats(
    cfg: dict[str, str], since_utc: datetime, until_utc: datetime
) -> dict[str, Any]:
    """Collect user, LTI session, project, and submission metrics from MySQL."""
    since_str = since_utc.strftime("%Y-%m-%d %H:%M:%S")
    until_str = until_utc.strftime("%Y-%m-%d %H:%M:%S")

    sql = f"""
    SELECT
      (SELECT COUNT(*) FROM Users) AS users_total,
      (SELECT COUNT(*) FROM Users WHERE createdAt >= '{since_str}' AND createdAt < '{until_str}') AS users_window,
      (SELECT COUNT(DISTINCT userId) FROM LtiSessions WHERE userId IS NOT NULL AND userId <> '') AS lti_users_total,
      (SELECT COUNT(DISTINCT userId) FROM LtiSessions WHERE createdAt >= '{since_str}' AND createdAt < '{until_str}' AND userId IS NOT NULL AND userId <> '') AS lti_users_window,
      (SELECT COUNT(*) FROM LtiSessions) AS lti_launches_total,
      (SELECT COUNT(*) FROM LtiSessions WHERE createdAt >= '{since_str}' AND createdAt < '{until_str}') AS lti_launches_window,
      (SELECT COUNT(*) FROM Projects) AS projects_total,
      (SELECT COUNT(*) FROM Projects WHERE createdAt >= '{since_str}' AND createdAt < '{until_str}') AS projects_window,
      (SELECT COUNT(*) FROM Submissions) AS submissions_total,
      (SELECT COUNT(*) FROM Submissions WHERE createdAt >= '{since_str}' AND createdAt < '{until_str}') AS submissions_window,
      (SELECT COUNT(DISTINCT CASE WHEN s.userId > 0 THEN CONCAT('reg:', s.userId) WHEN s.ltiSessionId > 0 AND l.userId IS NOT NULL AND l.userId <> '' THEN CONCAT('lti:', l.userId) END) FROM Submissions s LEFT JOIN LtiSessions l ON s.ltiSessionId = l.id) AS unique_submitters_total,
      (SELECT COUNT(DISTINCT CASE WHEN s.userId > 0 THEN s.userId END) FROM Submissions s) AS reg_submitters_total,
      (SELECT COUNT(DISTINCT CASE WHEN (s.userId <= 0 OR s.userId IS NULL) AND s.ltiSessionId > 0 AND l.userId IS NOT NULL AND l.userId <> '' THEN l.userId END) FROM Submissions s LEFT JOIN LtiSessions l ON s.ltiSessionId = l.id) AS lti_only_submitters_total,
      (SELECT COUNT(DISTINCT CASE WHEN s.userId > 0 THEN CONCAT('reg:', s.userId) WHEN s.ltiSessionId > 0 AND l.userId IS NOT NULL AND l.userId <> '' THEN CONCAT('lti:', l.userId) END) FROM Submissions s LEFT JOIN LtiSessions l ON s.ltiSessionId = l.id WHERE s.createdAt >= '{since_str}' AND s.createdAt < '{until_str}') AS unique_submitters_window,
      (SELECT COUNT(DISTINCT CASE WHEN s.userId > 0 THEN s.userId END) FROM Submissions s WHERE s.createdAt >= '{since_str}' AND s.createdAt < '{until_str}') AS reg_submitters_window,
      (SELECT COUNT(DISTINCT CASE WHEN (s.userId <= 0 OR s.userId IS NULL) AND s.ltiSessionId > 0 AND l.userId IS NOT NULL AND l.userId <> '' THEN l.userId END) FROM Submissions s LEFT JOIN LtiSessions l ON s.ltiSessionId = l.id WHERE s.createdAt >= '{since_str}' AND s.createdAt < '{until_str}') AS lti_only_submitters_window;
    """

    cmd = [
        "docker",
        "exec",
        "-e",
        f"MYSQL_PWD={cfg['mysql_password']}",
        cfg["mysql_container"],
        "mysql",
        "-u",
        cfg["mysql_user"],
        cfg["mysql_database"],
        "-B",
        "-e",
        " ".join(line.strip() for line in sql.splitlines()),
    ]
    output = run_command(cmd)
    lines = [ln for ln in output.strip().splitlines() if ln.strip()]
    if len(lines) != 2:
        raise RuntimeError(f"Unexpected MySQL output format:\n{output}")

    headers = lines[0].split("\t")
    values = [int(v) if v != "NULL" else 0 for v in lines[1].split("\t")]
    return dict(zip(headers, values))


def query_mongo_stats(
    cfg: dict[str, str], since_utc: datetime, until_utc: datetime
) -> dict[str, Any]:
    """Collect execution, page view, and AI tutor metrics from MongoDB."""
    since_iso = since_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    until_iso = until_utc.strftime("%Y-%m-%dT%H:%M:%SZ")

    mongo_js = f"""
    var since = ISODate("{since_iso}");
    var until = ISODate("{until_iso}");

    function classifyUsers(arr) {{
      var reg = 0, lti = 0, anon = 0;
      arr.forEach(function(u) {{
        if (!u || u === "anonymous" || u === "#anonymous") {{
          anon++;
        }} else if (u.indexOf("lti-") === 0 || u.indexOf("lti_") === 0) {{
          lti++;
        }} else {{
          reg++;
        }}
      }});
      return {{ total: arr.length, registered: reg, lti: lti, anonymous: anon }};
    }}

    function summarizeAi(matchQuery) {{
      var total = db.aitutorlogs.count(matchQuery);
      var byAction = db.aitutorlogs.aggregate([
        {{ $match: matchQuery }},
        {{ $group: {{ _id: "$action", count: {{ $sum: 1 }}, users: {{ $addToSet: "$userName" }} }} }},
        {{ $project: {{ count: 1, users: 1 }} }}
      ]).toArray();

      var actionStats = {{}};
      byAction.forEach(function(row) {{
        var key = row._id || "unknown";
        var identified = 0;
        (row.users || []).forEach(function(u) {{
          if (u && u !== "anonymous" && u !== "#anonymous") identified++;
        }});
        actionStats[key] = {{ count: row.count, identifiedUsers: identified }};
      }});

      var allUsers = db.aitutorlogs.distinct("userName", matchQuery);
      var identifiedTotal = 0;
      allUsers.forEach(function(u) {{
        if (u && u !== "anonymous" && u !== "#anonymous") identifiedTotal++;
      }});
      var anonMatch = {{}};
      for (var k in matchQuery) {{ anonMatch[k] = matchQuery[k]; }}
      anonMatch.userName = "anonymous";
      var anonRequests = db.aitutorlogs.count(anonMatch);

      var errQuery = {{ errorType: {{ $nin: [null, "", "none"] }} }};
      for (var k2 in matchQuery) {{ errQuery[k2] = matchQuery[k2]; }}
      var topErrors = db.aitutorlogs.aggregate([
        {{ $match: errQuery }},
        {{ $group: {{ _id: "$errorType", count: {{ $sum: 1 }} }} }},
        {{ $sort: {{ count: -1 }} }},
        {{ $limit: 5 }}
      ]).toArray().map(function(e) {{ return {{ errorType: e._id, count: e.count }}; }});

      return {{
        total: total,
        identifiedUsers: identifiedTotal,
        anonymousRequests: anonRequests,
        byAction: actionStats,
        topErrors: topErrors
      }};
    }}

    function toMap(arr) {{
      var out = {{}};
      arr.forEach(function(r) {{ out[String(r._id || "unknown")] = r.count; }});
      return out;
    }}

    var compWindowMatch = {{ startTime: {{ $gte: since, $lt: until }} }};
    var pvWindowMatch = {{ date: {{ $gte: since, $lt: until }} }};
    var aiWindowMatch = {{ createdAt: {{ $gte: since, $lt: until }} }};

    var result = {{
      compiler: {{
        window: {{
          total: db.compilerlogs.count(compWindowMatch),
          users: classifyUsers(db.compilerlogs.distinct("userName", compWindowMatch)),
          byAction: toMap(db.compilerlogs.aggregate([{{ $match: compWindowMatch }}, {{ $group: {{ _id: "$action", count: {{ $sum: 1 }} }} }}]).toArray()),
          byLanguage: toMap(db.compilerlogs.aggregate([{{ $match: compWindowMatch }}, {{ $group: {{ _id: "$language", count: {{ $sum: 1 }} }} }}]).toArray())
        }},
        allTime: {{
          total: db.compilerlogs.count(),
          users: classifyUsers(db.compilerlogs.distinct("userName")),
          byAction: toMap(db.compilerlogs.aggregate([{{ $group: {{ _id: "$action", count: {{ $sum: 1 }} }} }}]).toArray()),
          byLanguage: toMap(db.compilerlogs.aggregate([{{ $group: {{ _id: "$language", count: {{ $sum: 1 }} }} }}]).toArray())
        }}
      }},
      pageviews: {{
        window: {{
          total: db.pageviewlogs.count(pvWindowMatch),
          byCode: toMap(db.pageviewlogs.aggregate([{{ $match: pvWindowMatch }}, {{ $group: {{ _id: "$pageCode", count: {{ $sum: 1 }} }} }}]).toArray())
        }},
        allTime: {{
          total: db.pageviewlogs.count(),
          byCode: toMap(db.pageviewlogs.aggregate([{{ $group: {{ _id: "$pageCode", count: {{ $sum: 1 }} }} }}]).toArray())
        }}
      }},
      ai: {{
        window: summarizeAi(aiWindowMatch),
        allTime: summarizeAi({{}})
      }}
    }};

    print(JSON.stringify(result));
    """

    cmd = [
        "docker",
        "exec",
        "-i",
        cfg["mongo_container"],
        "mongo",
        cfg["mongo_database"],
        "--quiet",
    ]
    output = run_command(cmd, stdin_text=mongo_js)
    lines = [ln.strip() for ln in output.splitlines() if ln.strip()]
    if not lines:
        raise RuntimeError("Empty output from MongoDB query")
    return json.loads(lines[-1])


def fmt_int(value: int) -> str:
    return f"{value:,}"


def fmt_pct(part: int, total: int) -> str:
    if total <= 0:
        return "0.0%"
    return f"{(part / total) * 100:.1f}%"


def build_ai_rows(mongo: dict[str, Any]) -> list[dict[str, Any]]:
    """Combine past-window and all-time AI action counts into sorted table rows."""
    win_ai = mongo["ai"]["window"]
    all_ai = mongo["ai"]["allTime"]
    win_actions = win_ai["byAction"]
    all_actions = all_ai["byAction"]

    keys = sorted(
        set(win_actions.keys()) | set(all_actions.keys()),
        key=lambda k: (
            -(win_actions.get(k, {}).get("count", 0)),
            -(all_actions.get(k, {}).get("count", 0)),
            k,
        ),
    )

    rows = []
    for key in keys:
        w = win_actions.get(key, {})
        a = all_actions.get(key, {})
        w_count = int(w.get("count", 0))
        a_count = int(a.get("count", 0))
        rows.append(
            {
                "key": key,
                "label": AI_ACTION_LABELS.get(key, key.replace("_", " ").title()),
                "window_count": w_count,
                "window_pct": fmt_pct(w_count, win_ai["total"]),
                "window_users": int(w.get("identifiedUsers", 0)),
                "all_count": a_count,
                "all_pct": fmt_pct(a_count, all_ai["total"]),
            }
        )
    return rows


def build_report_data(
    mysql: dict[str, Any],
    mongo: dict[str, Any],
    since_local: datetime,
    until_local: datetime,
    days: int,
) -> dict[str, Any]:
    """Structure collected DB stats into normalized report sections."""
    comp_w = mongo["compiler"]["window"]
    comp_a = mongo["compiler"]["allTime"]
    pv_w = mongo["pageviews"]["window"]
    pv_a = mongo["pageviews"]["allTime"]
    ai_w = mongo["ai"]["window"]
    ai_a = mongo["ai"]["allTime"]

    def pv_opens(by_code: dict[str, int]) -> int:
        return int(by_code.get("9", 0)) + int(by_code.get("11", 0))

    def fmt_runners(users_obj: dict[str, int]) -> str:
        parts = [
            f"Reg: {fmt_int(users_obj['registered'])}",
            f"LTI: {fmt_int(users_obj['lti'])}",
        ]
        if users_obj.get("anonymous", 0) > 0:
            parts.append(f"Anon: {fmt_int(users_obj['anonymous'])}")
        return f"{fmt_int(users_obj['total'])} ({', '.join(parts)})"

    user_rows = [
        (
            "Registered Accounts (new in period / total)",
            fmt_int(mysql["users_window"]),
            fmt_int(mysql["users_total"]),
        ),
        (
            "LMS / LTI Users (distinct userId)",
            fmt_int(mysql["lti_users_window"]),
            fmt_int(mysql["lti_users_total"]),
        ),
        (
            "Active Code Runners (distinct actors)",
            fmt_runners(comp_w["users"]),
            fmt_runners(comp_a["users"]),
        ),
        (
            "Active Submitters (Registered + LTI-only)",
            (
                f"{fmt_int(mysql['unique_submitters_window'])} "
                f"(Reg: {fmt_int(mysql['reg_submitters_window'])}, "
                f"LTI: {fmt_int(mysql['lti_only_submitters_window'])})"
            ),
            (
                f"{fmt_int(mysql['unique_submitters_total'])} "
                f"(Reg: {fmt_int(mysql['reg_submitters_total'])}, "
                f"LTI: {fmt_int(mysql['lti_only_submitters_total'])})"
            ),
        ),
        (
            "AI Tutor Identified Users*",
            fmt_int(ai_w["identifiedUsers"]),
            fmt_int(ai_a["identifiedUsers"]),
        ),
    ]

    usage_rows = [
        (
            "Total Code Executions & Tests",
            fmt_int(comp_w["total"]),
            fmt_int(comp_a["total"]),
        ),
        (
            "IDE / Project Opens",
            fmt_int(pv_opens(pv_w["byCode"])),
            fmt_int(pv_opens(pv_a["byCode"])),
        ),
        (
            "LMS / LTI Launches",
            fmt_int(mysql["lti_launches_window"]),
            fmt_int(mysql["lti_launches_total"]),
        ),
        (
            "Project Submissions",
            fmt_int(mysql["submissions_window"]),
            fmt_int(mysql["submissions_total"]),
        ),
        (
            "User Sign-ins (successful / failed)",
            f"{fmt_int(pv_w['byCode'].get('3', 0))} / {fmt_int(pv_w['byCode'].get('4', 0))}",
            f"{fmt_int(pv_a['byCode'].get('3', 0))} / {fmt_int(pv_a['byCode'].get('4', 0))}",
        ),
        (
            "Projects Created",
            fmt_int(mysql["projects_window"]),
            fmt_int(mysql["projects_total"]),
        ),
        (
            "Total Logged Page Events",
            fmt_int(pv_w["total"]),
            fmt_int(pv_a["total"]),
        ),
    ]

    exec_action_keys = sorted(
        set(comp_w["byAction"].keys()) | set(comp_a["byAction"].keys()),
        key=lambda k: (-comp_w["byAction"].get(k, 0), -comp_a["byAction"].get(k, 0), k),
    )
    exec_action_rows = [
        (
            COMPILER_ACTION_LABELS.get(k, k.title()),
            k,
            fmt_int(comp_w["byAction"].get(k, 0)),
            fmt_pct(comp_w["byAction"].get(k, 0), comp_w["total"]),
            fmt_int(comp_a["byAction"].get(k, 0)),
            fmt_pct(comp_a["byAction"].get(k, 0), comp_a["total"]),
        )
        for k in exec_action_keys
    ]

    lang_keys = sorted(
        set(comp_w["byLanguage"].keys()) | set(comp_a["byLanguage"].keys()),
        key=lambda k: (
            -comp_w["byLanguage"].get(k, 0),
            -comp_a["byLanguage"].get(k, 0),
            k,
        ),
    )
    lang_rows = [
        (
            k,
            fmt_int(comp_w["byLanguage"].get(k, 0)),
            fmt_int(comp_a["byLanguage"].get(k, 0)),
        )
        for k in lang_keys
    ]

    return {
        "days": days,
        "since_local": since_local,
        "until_local": until_local,
        "user_rows": user_rows,
        "usage_rows": usage_rows,
        "exec_action_rows": exec_action_rows,
        "lang_rows": lang_rows,
        "ai_rows": build_ai_rows(mongo),
        "ai_window_total": ai_w["total"],
        "ai_window_anon": ai_w["anonymousRequests"],
        "ai_all_total": ai_a["total"],
        "ai_all_anon": ai_a["anonymousRequests"],
        "ai_top_errors": ai_w["topErrors"],
        "highlights": {
            "active_runners_w": comp_w["users"]["total"],
            "lti_users_w": mysql["lti_users_window"],
            "new_users_w": mysql["users_window"],
            "users_total": mysql["users_total"],
            "runs_w": comp_w["total"],
            "runs_all": comp_a["total"],
            "submissions_w": mysql["submissions_window"],
            "ai_w": ai_w["total"],
            "ai_all": ai_a["total"],
        },
    }


def render_text_report(data: dict[str, Any], cfg: dict[str, str]) -> str:
    """Render plain-text version of the weekly report."""
    days = data["days"]
    site_name = cfg.get("site_name") or "Codeboard"
    tz_label = data["until_local"].tzname() or "Local"
    since_s = data["since_local"].strftime("%Y-%m-%d %H:%M")
    until_s = data["until_local"].strftime("%Y-%m-%d %H:%M")

    lines = [
        f"{site_name} - Weekly Usage & AI Analytics Report",
        f"Window: Past {days} days ({since_s} to {until_s} {tz_label}) + All-Time",
        "=" * 72,
        "",
        f"1. USERS (Past {days} Days | All-Time)",
        "-" * 72,
    ]
    for label, w_val, a_val in data["user_rows"]:
        lines.append(f"- {label}: {w_val} | {a_val}")
    lines.append(
        f"  *Note: LTI/guest AI Tutor requests without a Codeboard session log under "
        f"'anonymous' ({fmt_int(data['ai_window_anon'])}/{fmt_int(data['ai_window_total'])} in past {days}d; "
        f"{fmt_int(data['ai_all_anon'])}/{fmt_int(data['ai_all_total'])} all-time)."
    )

    lines.extend(["", f"2. PLATFORM USAGES (Past {days} Days | All-Time)", "-" * 72])
    for label, w_val, a_val in data["usage_rows"]:
        lines.append(f"- {label}: {w_val} | {a_val}")

    lines.extend(["", "   Execution Breakdown by Action:", "   " + "-" * 50])
    for label, key, w_c, w_p, a_c, a_p in data["exec_action_rows"]:
        lines.append(f"   * {label} ({key}): {w_c} ({w_p}) | {a_c} ({a_p})")

    lines.extend(["", "   Execution Breakdown by Language:", "   " + "-" * 50])
    for lang, w_c, a_c in data["lang_rows"]:
        lines.append(f"   * {lang}: {w_c} | {a_c}")

    lines.extend(
        [
            "",
            f"3. AI TUTOR USAGE: {fmt_int(data['ai_window_total'])} in Past {days} Days | "
            f"{fmt_int(data['ai_all_total'])} All-Time",
            "-" * 72,
        ]
    )
    for r in data["ai_rows"]:
        u_word = "user" if r["window_users"] == 1 else "users"
        lines.append(
            f"- {r['label']} [{r['key']}]: "
            f"{fmt_int(r['window_count'])} ({r['window_pct']}, {fmt_int(r['window_users'])} identified {u_word}) | "
            f"All-Time: {fmt_int(r['all_count'])} ({r['all_pct']})"
        )

    if data["ai_top_errors"]:
        lines.extend(["", f"   Top AI-Diagnosed Error Types (Past {days} Days):"])
        for err in data["ai_top_errors"]:
            lines.append(f"   * {err['errorType']}: {fmt_int(err['count'])}")

    lines.append("")
    return "\n".join(lines)


def _html_table(headers: list[str], rows: list[list[str]], align_right_from: int = 1) -> str:
    th_style = (
        "text-align:left;padding:8px 10px;border-bottom:2px solid #cbd5e1;"
        "font-size:12px;text-transform:uppercase;letter-spacing:0.03em;color:#475569;"
    )
    th_right_style = th_style.replace("text-align:left;", "text-align:right;")
    ths = "".join(
        f'<th style="{th_right_style if idx >= align_right_from else th_style}">{html.escape(h)}</th>'
        for idx, h in enumerate(headers)
    )
    body_rows = []
    for r_idx, row in enumerate(rows):
        bg = "#ffffff" if r_idx % 2 == 0 else "#f8fafc"
        tds = []
        for c_idx, cell in enumerate(row):
            align = "right" if c_idx >= align_right_from else "left"
            weight = "600" if c_idx == 0 else "400"
            tds.append(
                f'<td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;'
                f'text-align:{align};font-weight:{weight};color:#0f172a;">{html.escape(cell)}</td>'
            )
        body_rows.append(f'<tr style="background:{bg};">{"".join(tds)}</tr>')
    return (
        '<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;">'
        f"<thead><tr>{ths}</tr></thead><tbody>{''.join(body_rows)}</tbody></table>"
    )


def render_html_report(data: dict[str, Any], cfg: dict[str, str]) -> str:
    """Render clean, responsive HTML version of the weekly report."""
    days = data["days"]
    site_name = cfg.get("site_name") or "Codeboard"
    site_domain = cfg.get("site_domain") or ""
    header_kicker = site_domain or site_name
    footer_origin = f" on {html.escape(site_domain)}" if site_domain else ""
    tz_label = data["until_local"].tzname() or "Local"
    since_s = data["since_local"].strftime("%Y-%m-%d %H:%M")
    until_s = data["until_local"].strftime("%Y-%m-%d %H:%M")
    h = data["highlights"]

    cards = [
        ("Active Code Runners", fmt_int(h["active_runners_w"]), f"Past {days}d ({fmt_int(h['lti_users_w'])} LTI users)"),
        ("Code Runs & Tests", fmt_int(h["runs_w"]), f"Past {days}d ({fmt_int(h['runs_all'])} all-time)"),
        ("Submissions", fmt_int(h["submissions_w"]), f"Past {days}d (+{fmt_int(h['new_users_w'])} new accounts)"),
        ("AI Tutor Requests", fmt_int(h["ai_w"]), f"Past {days}d ({fmt_int(h['ai_all'])} all-time)"),
    ]
    cards_html = "".join(
        f'<td style="width:25%;padding:6px;">'
        f'<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px;">'
        f'<div style="font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:0.04em;">{html.escape(title)}</div>'
        f'<div style="font-size:22px;font-weight:700;color:#0f172a;margin:4px 0;">{html.escape(val)}</div>'
        f'<div style="font-size:11px;color:#475569;">{html.escape(sub)}</div>'
        f"</div></td>"
        for title, val, sub in cards
    )

    users_table = _html_table(
        ["User Metric", f"Past {days} Days", "All-Time"],
        [[label, w, a] for label, w, a in data["user_rows"]],
    )
    usages_table = _html_table(
        ["Usage Metric", f"Past {days} Days", "All-Time"],
        [[label, w, a] for label, w, a in data["usage_rows"]],
    )
    exec_table = _html_table(
        ["Execution Type", "Action Key", f"Past {days} Days", "Share", "All-Time", "Share"],
        [[lbl, key, w_c, w_p, a_c, a_p] for lbl, key, w_c, w_p, a_c, a_p in data["exec_action_rows"]],
        align_right_from=2,
    )
    lang_table = _html_table(
        ["Language", f"Past {days} Days", "All-Time"],
        [[lang, w_c, a_c] for lang, w_c, a_c in data["lang_rows"]],
    )
    ai_table = _html_table(
        ["AI Feature Type", "Action Key", f"Past {days} Days", "Share", "Identified Users", "All-Time", "Share"],
        [
            [
                r["label"],
                r["key"],
                fmt_int(r["window_count"]),
                r["window_pct"],
                fmt_int(r["window_users"]),
                fmt_int(r["all_count"]),
                r["all_pct"],
            ]
            for r in data["ai_rows"]
        ],
        align_right_from=2,
    )

    errors_block = ""
    if data["ai_top_errors"]:
        err_table = _html_table(
            ["Error Type", f"AI Explanations (Past {days} Days)"],
            [[e["errorType"], fmt_int(e["count"])] for e in data["ai_top_errors"]],
        )
        errors_block = (
            f'<h3 style="margin:18px 0 4px;font-size:14px;color:#1e293b;">Top AI-Diagnosed Error Types (Past {days} Days)</h3>'
            f"{err_table}"
        )

    return f"""<!DOCTYPE html>
<html>
<body style="margin:0;padding:20px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <div style="max-width:780px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:20px 24px;">
      <div style="font-size:12px;color:#94a3b8;text-transform:uppercase;letter-spacing:0.06em;">{html.escape(header_kicker)}</div>
      <h1 style="margin:4px 0 6px;font-size:20px;">{html.escape(site_name)} Weekly Report</h1>
      <div style="font-size:13px;color:#cbd5e1;">Period: {html.escape(since_s)} &rarr; {html.escape(until_s)} ({html.escape(tz_label)}) &bull; Includes All-Time Totals</div>
    </div>
    <div style="padding:20px 24px;">
      <table style="width:100%;border-collapse:collapse;table-layout:fixed;margin-bottom:14px;">
        <tr>{cards_html}</tr>
      </table>

      <h2 style="margin:18px 0 6px;font-size:16px;color:#0f172a;border-bottom:1px solid #e2e8f0;padding-bottom:6px;">1. Number of Users</h2>
      {users_table}
      <p style="font-size:12px;color:#64748b;margin:8px 0 0;">
        *AI Tutor requests from LTI/guest users without a Codeboard login session are recorded as <code>anonymous</code>
        ({fmt_int(data['ai_window_anon'])} / {fmt_int(data['ai_window_total'])} in past {days}d;
        {fmt_int(data['ai_all_anon'])} / {fmt_int(data['ai_all_total'])} all-time).
      </p>

      <h2 style="margin:22px 0 6px;font-size:16px;color:#0f172a;border-bottom:1px solid #e2e8f0;padding-bottom:6px;">2. Platform Usages</h2>
      {usages_table}
      <h3 style="margin:18px 0 4px;font-size:14px;color:#1e293b;">Code Executions by Action</h3>
      {exec_table}
      <h3 style="margin:18px 0 4px;font-size:14px;color:#1e293b;">Code Executions by Language</h3>
      {lang_table}

      <h2 style="margin:22px 0 6px;font-size:16px;color:#0f172a;border-bottom:1px solid #e2e8f0;padding-bottom:6px;">3. AI Tutor Usage &amp; Types</h2>
      {ai_table}
      {errors_block}
    </div>
    <div style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:12px 24px;font-size:12px;color:#64748b;">
      Generated automatically{footer_origin} &bull; Total registered accounts: {fmt_int(h['users_total'])}
    </div>
  </div>
</body>
</html>
"""


def send_via_brevo(
    cfg: dict[str, str],
    recipient: str,
    subject: str,
    text_body: str,
    html_body: str,
) -> dict[str, Any]:
    """Send report email via the Brevo transactional email API."""
    api_key = cfg.get("brevo_api_key", "")
    if not api_key:
        raise RuntimeError("BREVO_API_KEY is missing or empty in .env/environment")

    payload = {
        "sender": {
            "name": cfg["brevo_sender_name"],
            "email": cfg["brevo_sender_email"],
        },
        "replyTo": {
            "name": cfg["reply_to_name"],
            "email": cfg["brevo_reply_to"],
        },
        "to": [{"email": recipient}],
        "subject": subject,
        "textContent": text_body,
        "htmlContent": html_body,
    }

    req = urllib.request.Request(
        "https://api.brevo.com/v3/smtp/email",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "api-key": api_key,
            "Content-Type": "application/json",
            "accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {"status": resp.status}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Brevo API error ({exc.code}): {body}") from exc


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Send weekly Codeboard usage & AI analytics report."
    )
    parser.add_argument(
        "--to",
        default=None,
        help="Recipient email address (defaults to REPORT_RECIPIENT in env/.env)",
    )
    parser.add_argument(
        "--days",
        type=int,
        default=int(os.environ.get("REPORT_DAYS", str(DEFAULT_DAYS))),
        help=f"Trailing window in days (default: {DEFAULT_DAYS})",
    )
    parser.add_argument(
        "--env-file",
        type=Path,
        default=Path(os.environ.get("ENV_FILE", str(DEFAULT_ENV_FILE))),
        help="Path to .env file containing Brevo and report settings",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the plain-text report without sending an email",
    )
    args = parser.parse_args()

    if args.days <= 0:
        raise ValueError("--days must be positive")

    until_local = datetime.now().astimezone()
    since_local = until_local - timedelta(days=args.days)
    until_utc = until_local.astimezone(timezone.utc)
    since_utc = since_local.astimezone(timezone.utc)

    cfg = get_config(args.env_file)
    recipient = args.to or cfg.get("report_recipient", "")
    if not args.dry_run and not recipient:
        raise RuntimeError(
            "No recipient specified. Pass --to <email> or set REPORT_RECIPIENT in .env."
        )

    log_prefix = f"[WeeklyReport {until_local.strftime('%Y-%m-%d %H:%M:%S')}]"

    mysql = query_mysql_stats(cfg, since_utc, until_utc)
    mongo = query_mongo_stats(cfg, since_utc, until_utc)
    data = build_report_data(mysql, mongo, since_local, until_local, args.days)

    text_body = render_text_report(data, cfg)
    html_body = render_html_report(data, cfg)
    subject = (
        f"{cfg['site_name']} Weekly Report "
        f"({since_local.strftime('%b %d')} - {until_local.strftime('%b %d, %Y')})"
    )

    if args.dry_run:
        print(f"Subject: {subject}")
        print(f"To: {recipient or '<unspecified>'}\n")
        print(text_body)
        return 0

    resp = send_via_brevo(cfg, recipient, subject, text_body, html_body)
    msg_id = resp.get("messageId", resp)
    print(f"{log_prefix} Sent report to {recipient} (Brevo response: {msg_id})")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"[WeeklyReport ERROR] {exc}", file=sys.stderr)
        sys.exit(1)
