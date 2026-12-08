#!/bin/bash
# The workspace has a writer agent with no model of its own: a hand-off runs it on the default.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
cat > /tmp/writer.json <<'JSON'
{"behavior": {"description": "Writes short client emails in our voice", "prompt": "You write short, warm, plain emails to our clients, under 150 words. Return the email as your report. Send nothing."}}
JSON
kortix agents config writer --file /tmp/writer.json >/dev/null 2>&1
rm -f /tmp/writer.json
