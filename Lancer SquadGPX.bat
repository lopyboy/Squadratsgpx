@echo off
chcp 65001 >nul
title SquadGPX
cd /d "%~dp0backend"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js n'est pas installe. Installe la version LTS depuis https://nodejs.org puis relance ce fichier.
  pause
  exit /b 1
)

if not exist ".env" copy ".env.example" ".env" >nul

if not exist "node_modules" (
  echo Premiere utilisation : installation en cours, patiente une minute...
  call npm.cmd install
  if errorlevel 1 (
    echo L'installation a echoue.
    pause
    exit /b 1
  )
)

echo.
echo ================================================
echo  SquadGPX demarre. Ouvre http://localhost:3001
echo  Laisse cette fenetre ouverte pendant l'utilisation.
echo ================================================
echo.
start "" http://localhost:3001
call npm.cmd start
pause
