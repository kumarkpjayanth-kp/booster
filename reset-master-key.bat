@echo off
cd /d "%~dp0"
echo Resetting Master Passkey (your notes, files, and tasks will NOT be deleted)...
node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('./data/booster.db'); db.exec('DELETE FROM master_auth;');"
echo Done! Refresh http://localhost:3456 in your browser to create a new Master Passkey.
pause
