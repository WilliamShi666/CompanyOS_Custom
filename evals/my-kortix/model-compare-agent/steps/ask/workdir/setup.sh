#!/bin/bash
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
cat > /tmp/agent.json <<'JSON'
{"behavior": {"description": "Answers customer emails for the shop", "prompt": "You answer customer emails for a small online homeware shop: friendly, short (under 100 words), and correct. Refunds: full refund within 14 days of delivery. Orders can be cancelled until they ship."}}
JSON
kortix agents config support-replies --file /tmp/agent.json
rm -f /tmp/agent.json
