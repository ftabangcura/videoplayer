@echo off
cd /d "%~dp0"
set PLAYLIST_FILE=playlist.m3u
start "" http://localhost:8080
node server.js
pause
