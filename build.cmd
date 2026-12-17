@echo off
cd /d "%~dp0"
node --check server.mjs || exit /b 1
node --check sites.mjs || exit /b 1
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /r:System.Web.Extensions.dll /out:CrabOS.exe TimerApp.cs || exit /b 1
echo CrabOS.exe ready
