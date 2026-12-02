#!/usr/bin/env python3
"""Prepare the existing private updater Worker with a scoped export and a hardened brief."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


SOURCE_VERSION = "efe2544f628c891d8d0a8f85bcce2624c19805b2"
STATE_ROUTE = '''
      if (url.pathname === "/personal/updates-state" && request.method === "GET") {
        const bearer = await readBearerToken(request);
        if (!(await timingSafeMatches(bearer, env.PERSONAL_STATE_TOKEN ?? ""))) {
          return Response.json({ error: "Not found" }, { status: 404, headers: COMMON_HEADERS });
        }
        const config = await getDndConfig(env.STATE_KV);
        const now = new Date();
        const queue = await env.ALERT_QUEUE.getByName("global").getState(now.getTime());
        return Response.json({
          config,
          in_quiet_hours: isInQuietHours(now, config),
          pending_alerts: queue.pending.map(({ alias, system_name, item }) => ({ alias, system_name, item })),
          notified_fingerprints: queue.notifiedFingerprints,
        }, { status: 200, headers: COMMON_HEADERS });
      }
'''


STATE_TEST = '''
  it("separates update state from ingest and admin access", async () => {
    const stateUrl = "https://" + TEST_ENV.PRIMARY_HOST + "/personal/updates-state";
    for (const token of [TEST_ENV.INGEST_TOKEN, TEST_ENV.ADMIN_TOKEN, "wrong-token"]) {
      const rejected = await h.mf.dispatchFetch(stateUrl, { headers: { Authorization: "Bearer " + token } });
      expect(rejected.status).toBe(404);
    }
    const accepted = await h.mf.dispatchFetch(stateUrl, {
      headers: { Authorization: "Bearer " + TEST_ENV.PERSONAL_STATE_TOKEN },
    });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await accepted.json()).toHaveProperty("pending_alerts");
  });
'''

def substitute(text, source, replacement):
    if text.count(source) != 1:
        raise ValueError("Source changed. Update and re-test the edge assembly before proceeding.")
    return text.replace(source, replacement)


def prepare(source, destination, config):
    commit = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
    if commit != SOURCE_VERSION:
        raise ValueError("Source checkout must be at the pinned commit")
    if destination.exists():
        raise ValueError("Destination already exists")
    with tempfile.TemporaryDirectory(dir=destination.parent) as workdir:
        work = Path(workdir) / "worker"
        shutil.copytree(
            source / "worker", work,
            ignore=shutil.ignore_patterns("node_modules", ".wrangler", ".dev.vars*", ".env*", "wrangler.jsonc"),
        )
        if config:
            shutil.copyfile(config, work / "wrangler.jsonc")
        shutil.copyfile(Path(__file__).with_name("sanitize-brief.ts"), work / "src" / "sanitize-brief.ts")
        entry = work / "src" / "index.ts"
        code = entry.read_text()
        first = code.index("function escapeHtml(")
        last = code.index("function isValidIngestPayload(")
        rendering = code[first:last].replace("function renderBriefHtml(", "export function renderBriefHtml(", 1)
        renderer = work / "src" / "report-html.ts"
        renderer.write_text('import type { SanitizedBrief } from "./types";\n\n' + rendering)
        code = (
            'import { sanitizeBrief } from "./sanitize-brief";\n'
            'import { renderBriefHtml } from "./report-html";\n'
            + code[:first] + code[last:]
        )
        code = substitute(code, '      if (parts[0] === "brief"', STATE_ROUTE + '\n      if (parts[0] === "brief"')
        code = substitute(code, '        if (parts[2] === "brief.json") {\n          return Response.json(brief,',
                          '        const safeBrief = await sanitizeBrief(brief, env.BRIEF_PSEUDONYM_KEY, env.BRIEF_PUBLIC_IDENTIFIERS);\n'
                          '        if (parts[2] === "brief.json") {\n          return Response.json(safeBrief,')
        code = substitute(code, 'return new Response(renderBriefHtml(brief),', 'return new Response(renderBriefHtml(safeBrief),')
        code = substitute(code, '              brief,\n              digest_preview:',
                          '              brief: brief ? await sanitizeBrief(brief, env.BRIEF_PSEUDONYM_KEY, env.BRIEF_PUBLIC_IDENTIFIERS) : null,\n'
                          '              digest_preview:')
        entry.write_text(code)
        env = work / "src" / "env.d.ts"
        env.write_text(env.read_text().replace(
            '  BARK_URL: string;', '  BARK_URL: string;\n  PERSONAL_STATE_TOKEN?: string;\n  BRIEF_PUBLIC_IDENTIFIERS?: string;\n  BRIEF_PSEUDONYM_KEY?: string;',
        ))
        test = work / "src" / "worker.integration.test.ts"
        tests = substitute(
            test.read_text(),
            "const TEST_ENV = {",
            'const TEST_ENV = {\n  PERSONAL_STATE_TOKEN: "test-scoped-update-state-token",',
        )
        alert_test = '  it("enforces /ingest auth and schema validation"'
        tests = substitute(tests, alert_test, STATE_TEST + "\n" + alert_test)
        tests = (
            'import { buildSanitizedBrief, computeDiff } from "./logic";\n'
            'import { renderBriefHtml } from "./report-html";\n'
            + tests
        )
        test.write_text(substitute(
            tests,
            "expect(html).toContain(\"&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;\");",
            "expect(html).not.toContain(\"&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;\");"
            "\n    expect(briefText).not.toContain(\"<script>alert('xss')</script>\");"
            "\n    expect(html).toContain(\"Structured JSON\");"
            "\n    const payload = makeIngestPayload();"
            "\n    const direct = renderBriefHtml(buildSanitizedBrief(payload, computeDiff(null, payload), []));"
            "\n    expect(direct).toContain(\"&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;\");"
            "\n    expect(direct).not.toContain(\"<script>alert('xss')</script>\");",
        ))
        work.rename(destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--wrangler-config", type=Path, help="Private Wrangler settings for the existing Worker")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        prepare(args.source, args.destination, args.wrangler_config)
    except (subprocess.SubprocessError, ValueError, OSError) as error:
        print(f"Edge preparation failed ({type(error).__name__})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
