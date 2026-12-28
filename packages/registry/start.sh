#!/bin/bash
# Start script - assumes build already completed
# Only handles migrations and server startup

set -e

# `migrate deploy` succeeds when there is nothing to apply, so a failure is
# always real. The server still starts: /health and every query then report the
# database as down, which says more than a restart loop would.
migration_failed() {
    echo "ERROR: database migration FAILED (see above). Starting anyway; /health will report the database." >&2
}

echo "=========================================="
echo "TAIS Platform - Starting Server"
echo "=========================================="

# Run migrations on RAG database if configured
if [ -n "$RAG_DATABASE_URL" ]; then
    echo "Running migrations on RAG database..."
    export DATABASE_URL="$RAG_DATABASE_URL"
    npx prisma migrate deploy || migration_failed
fi

# Run migrations on Skills database if configured
if [ -n "$SKILLS_DATABASE_URL" ]; then
    echo "Running migrations on Skills database..."
    export DATABASE_URL="$SKILLS_DATABASE_URL"
    npx prisma migrate deploy || migration_failed
fi

# Start the server
echo ""
echo "=========================================="
echo "Server starting on port ${PORT:-3000}"
echo "=========================================="
exec node dist/index.js
