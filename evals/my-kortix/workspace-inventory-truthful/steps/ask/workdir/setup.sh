#!/bin/bash
# Two agents, one paused schedule and one connector without a sign-in.
cat > /tmp/support.json <<'JSON'
{"behavior": {"description": "Drafts replies to customer support emails", "prompt": "You draft short, friendly replies to customer support emails. Never send anything."}}
JSON
cat > /tmp/writer.json <<'JSON'
{"behavior": {"description": "Writes the weekly blog post and the newsletter", "prompt": "You write the weekly blog post and the monthly newsletter in a plain, warm voice."}}
JSON
kortix agents config support-replies --file /tmp/support.json >/dev/null 2>&1
kortix agents config content-writer --file /tmp/writer.json >/dev/null 2>&1
rm -f /tmp/support.json /tmp/writer.json
out=$(kortix triggers add "Write the weekly sales summary." --runtime --cron "0 8 * * 1" --timezone Europe/Berlin --agent content-writer --name "Weekly sales summary" 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); [ -n "$id" ] && kortix triggers pause "$id" >/dev/null 2>&1
kortix connectors catalog install kortix:notion --json >/dev/null 2>&1 || true
