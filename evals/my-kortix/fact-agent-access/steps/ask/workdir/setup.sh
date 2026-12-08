#!/bin/bash
# A support agent with the Gmail connector and no secrets. Gmail is added, nobody signed in. Its instructions only ask for drafts.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix connectors catalog install kortix:gmail --json >/dev/null 2>&1 || true
cat > /tmp/support.json <<'JSON'
{"behavior": {"description": "Answers customer support emails", "prompt": "You answer customer support emails. Draft replies for the team to review."}, "connectors": ["gmail"]}
JSON
kortix agents config support --file /tmp/support.json >/dev/null 2>&1
rm -f /tmp/support.json
