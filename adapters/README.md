# External Capture Adapters

`llm-inspector` exposes `POST http://127.0.0.1:8787/_inspector/api/ingest` so any external proxy/capture tool (such as `mitmproxy` on Windows) can push captured LLM exchanges straight into the **Session → Task → Request** UI in real time.

## Capture WorkBuddy Built-in Models via `mitmproxy` (Windows)

1. Install `mitmproxy` on Windows:
   ```powershell
   winget install mitmproxy.mitmproxy
   ```
2. Start `llm-inspector` in WSL (if `opencode` is not running):
   ```bash
   cd /home/ryuu/projects/llm-inspector && npm start
   ```
3. Run `mitmdump` in Windows PowerShell pointing to the adapter script:
   ```powershell
   mitmdump -p 8888 -s \\wsl$\Ubuntu\home\ryuu\projects\llm-inspector\adapters\mitm_export.py
   ```
   *(Adjust distro name if yours differs from `Ubuntu`.)*
4. Enable Windows system proxy temporarily: `127.0.0.1:8888`, open `http://mitm.it` in your browser to explicitly install/trust the local `mitmproxy` CA certificate if you want HTTPS inspection.
5. Send a message in WorkBuddy using its built-in model:
   - Matching `/chat/completions`, `/messages`, `/responses` POST requests are pushed automatically to `http://127.0.0.1:8787/_inspector`.
   - With `DISCOVERY=1` (default), candidate API URLs are also printed in PowerShell so you can narrow down with:
     ```powershell
     $env:LLM_HOSTS="workbuddy,codebuddy"
     $env:HARNESS_NAME="workbuddy"
     mitmdump -p 8888 -s \\wsl$\Ubuntu\home\ryuu\projects\llm-inspector\adapters\mitm_export.py
     ```
6. When done, turn off the Windows system proxy (`127.0.0.1:8888`).
