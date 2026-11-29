#!/usr/bin/env bash
# Mac / Linux : ./lancer.sh
cd "$(dirname "$0")/backend" || exit 1
[ -f .env ] || cp .env.example .env
[ -d node_modules ] || npm install
echo "SquadGPX : ouvre http://localhost:3001"
npm start
