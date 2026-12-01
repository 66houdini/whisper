#!/usr/bin/env bash
# Creates the integration-test resources on the logged-in Cloudflare account, if missing, and applies
# D1 migrations remotely. All are named whisper-rag-it and are safe to delete afterwards:
#   wrangler d1 delete whisper-rag-it; wrangler vectorize delete whisper-rag-it; wrangler r2 bucket delete whisper-rag-it
set -euo pipefail
cd "$(dirname "$0")/.."
W="pnpm exec wrangler"
NAME=whisper-rag-it

if ! $W d1 list --json 2>/dev/null | grep -q "\"name\": \"$NAME\""; then
  $W d1 create "$NAME"
fi
if ! $W vectorize list 2>/dev/null | grep -q "$NAME"; then
  $W vectorize create "$NAME" --dimensions=768 --metric=cosine
fi
if ! $W r2 bucket list 2>/dev/null | grep -q "name: *$NAME\$"; then
  $W r2 bucket create "$NAME"
fi

echo "D1 database id (put it in wrangler.integration.jsonc):"
$W d1 list --json | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')).find(x=>x.name==='$NAME');console.log(d?d.uuid:'NOT FOUND')"

$W d1 migrations apply "$NAME" --remote -c wrangler.integration.jsonc
