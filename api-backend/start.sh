#!/bin/sh
set -e

echo "Syncing Prisma schema to PostgreSQL..."
npx --yes prisma@6.19.3 db push --skip-generate

echo "Starting ActionPilot API Gateway..."
exec node dist/index.js
