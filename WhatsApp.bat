@echo off
setlocal
title Programador de WhatsApp
cd /d "%~dp0" || goto :error

if not exist "app.js" (
    echo Coloca este archivo en la misma carpeta que app.js.
    goto :error
)

where node.exe >nul 2>&1 || (
    echo No se encontro Node.js. Verifica que este instalado.
    goto :error
)

echo Iniciando WhatsApp. Deja abierta esta ventana mientras uses la app.

if exist ".env" (
    node.exe --env-file=".env" app.js
) else (
    node.exe app.js
)

if errorlevel 1 goto :error
exit /b 0

:error
echo.
echo Revisa el mensaje anterior.
pause
exit /b 1