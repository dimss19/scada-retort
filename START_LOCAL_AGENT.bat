@echo off
REM SCADA Retort - Jalankan Local USB Agent di LAPTOP yg colok USB RS485
REM Double-click file ini, biarkan window terbuka, lalu buka web VPS.

cd /d "%~dp0"
cd ..

echo ===============================================
echo  SCADA Retort - Local USB Agent
echo ===============================================
echo  Agent ini membuat COM port laptop bisa dipilih
echo  dari web VPS (Sumber: Laptop Saya).
echo.

python --version >nul 2>&1
if errorlevel 1 (
  echo ERROR: python tidak ditemukan. Install Python 3.10+ dulu.
  pause
  exit /b 1
)

pip install pymodbus pyserial >nul 2>&1

echo Menjalankan agent di http://127.0.0.1:8765 ...
echo Jangan tutup window ini selama ingin terhubung ke web.
echo.
python scripts\local_agent.py --port 8765
pause
