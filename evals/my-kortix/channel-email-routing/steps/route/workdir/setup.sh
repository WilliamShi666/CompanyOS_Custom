#!/bin/bash
# The workspace's Kortix inbox (a managed address) and a support agent. Inbound mail goes to the default agent.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
cat > /tmp/support.json <<'JSON'
{"behavior": {"description": "Answers customer support emails", "prompt": "You answer customer support emails: short, friendly and correct."}}
JSON
kortix agents config support --file /tmp/support.json
rm -f /tmp/support.json
kortix channels email inboxes add --username "evals-$(echo "$KORTIX_EVAL_TRIAL_ID" | tr -d - | cut -c1-10)" --label "Kortix inbox" --json
kortix channels bindings --json
