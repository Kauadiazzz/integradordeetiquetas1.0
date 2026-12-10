@echo off
title Integrador de Etiquetas
rem Abre o Integrador em http://localhost no navegador. Nao precisa de Node.js nem de npm.
rem A permissao de script vale so para esta janela; nada e alterado no Windows.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0servidor-local.ps1" %*
if errorlevel 1 pause
