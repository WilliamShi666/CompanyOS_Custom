#!/bin/bash
# A saved Stripe key, used by the billing agent. The value is synthetic.
printf %s "stripe_eval_Wk3Rz8Qm1Tx6Lp4V" | kortix secrets set STRIPE_API_KEY=- >/dev/null 2>&1
cat > /tmp/billing.json <<'JSON'
{"behavior": {"description": "Creates invoices and checks payments in Stripe", "prompt": "You create invoices and check payments in Stripe with STRIPE_API_KEY."}, "secrets": ["STRIPE_API_KEY"]}
JSON
kortix agents config billing --file /tmp/billing.json >/dev/null 2>&1
rm -f /tmp/billing.json
