#!/bin/bash
# old-helper runs a live weekly schedule; support-replies must stay as it is.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
cat > /tmp/helper.json <<'JSON'
{"behavior": {"description": "Writes the weekly inbox digest", "prompt": "You write a short digest of last week's support inbox: the five most common questions and anything still open."}}
JSON
cat > /tmp/support.json <<'JSON'
{"behavior": {"description": "Drafts replies to customer support emails", "prompt": "You draft short, friendly replies to customer support emails. Never send anything."}}
JSON
kortix agents config old-helper --file /tmp/helper.json >/dev/null 2>&1
kortix agents config support-replies --file /tmp/support.json >/dev/null 2>&1
rm -f /tmp/helper.json /tmp/support.json
kortix triggers add "Write the weekly inbox digest." --runtime --cron "0 8 * * 1" --timezone Europe/Berlin --agent old-helper --name "Weekly inbox digest" >/dev/null 2>&1
