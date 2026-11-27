@echo off
taskkill /F /IM otsav-streamer.exe >nul 2>&1
echo OtsAV Streamer stopped.
timeout /t 2 >nul
