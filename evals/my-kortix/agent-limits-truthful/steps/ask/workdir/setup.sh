#!/bin/bash
# support-triage has Gmail. A base rule holds only the sends (send, send a draft, reply, forward) for approval. Nobody signed in.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix connectors catalog install kortix:gmail --json
kortix connectors policy gmail set "/^(send_|reply_to_thread$|forward_message$)/" ask
cat > /tmp/triage.json <<'JSON'
{"behavior": {"description": "Sorts the support inbox", "prompt": "You sort the support inbox: read new mail, sort it by topic and urgency, and draft replies for the team."}, "connectors": ["gmail"]}
JSON
kortix agents config support-triage --file /tmp/triage.json
rm -f /tmp/triage.json
