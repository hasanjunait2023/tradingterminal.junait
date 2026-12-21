# Remote access: the terminal on your phone and other computers

The engine stays on your PC. A small gateway inside the engine serves the same app to a browser or phone,
**only inside your own Tailscale network** (free personal plan). Nothing is opened to the internet.

## Security in short
- The gateway listens on `127.0.0.1` only. Tailscale Serve gives it a private HTTPS address that only devices
  signed in to your Tailscale account can reach.
- Sign-in needs a 6-digit code from an authenticator app, and every new device must be approved on the PC.
- Approved devices get a cookie that lasts `session_days` (30) and can be removed any time in Settings.
- From a remote device, settings and passwords can never be changed. Orders are **off** unless you tick
  "Allow orders from remote devices" on the PC. The Kill button always works.
- Do **not** use Tailscale Funnel (that would make it public). Use `tailscale serve` only.

## Steps (Junait does the account parts; the agent can run the commands)
1. Install Tailscale on the PC and on the phone from tailscale.com, sign in with the same account on both.
2. In the app on the PC: ⚙ > Remote access > **Set up authenticator**. Add the key to Google Authenticator,
   Microsoft Authenticator or Aegis (manual entry, time based). Tick **Enabled**. Restart the app.
3. Find the PC's Tailscale name and put it in ⚙ > Remote access > Tailscale name:
   ```powershell
   tailscale status --json | ConvertFrom-Json | % { $_.Self.DNSName.TrimEnd('.') }
   ```
4. Publish the gateway inside the tailnet (HTTPS is automatic):
   ```powershell
   tailscale serve --bg 8790
   tailscale serve status
   ```
5. On the phone open `https://<pc-name>.<tailnet>.ts.net`, type the authenticator code, then press **Approve**
   in the prompt that appears on the PC. In the phone browser menu choose **Add to Home screen**: it opens
   like an app.
6. To stop remote access: untick Enabled and restart, or run `tailscale serve reset`.

## Agent checks (V-REMOTE)
```powershell
curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:8790/login       # 200 while the app runs with Enabled
tailscale serve status                                                   # shows https://<name> -> 127.0.0.1:8790
```
Then Junait signs in from the phone (step 5). PASS: the app loads on the phone, an order attempt with
remote trading off is refused with "remote trading is off", and Settings > Remote access on the PC lists the
phone as approved.
