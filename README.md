# Buzzer

Opens an apartment building's door from its intercom. The building calls a Twilio number when someone buzzes; Buzzer answers and plays the keypad tone (9) that opens the door.

- **Unlock window:** open the door for 15 minutes, 2 hours, or any time you pick, and every buzz in that window opens it.
- **Keywords:** otherwise the caller hears "Hello! Who is it?" and Twilio transcribes the answer. Saying one of your keywords (a courier's company name, a password) opens the door. Anything else gets a second try, then a polite no.
- **Quiet intercoms:** the caller's audio is also streamed to Buzzer. When Twilio hears no keyword and an ElevenLabs key is set, Buzzer amplifies that audio and has ElevenLabs transcribe it before deciding. The raw audio of the last 10 such calls stays in the database for tuning.
- **History:** every call, with what the caller said and why the door did or didn't open.

The web UI is meant to be private: it listens on its own port and is published only on a Tailscale tailnet (a sidecar runs `tailscale serve`). The public port serves nothing but Twilio's webhooks and refuses any request without a valid `X-Twilio-Signature`.

## Run

```sh
bun test
TWILIO_AUTH_TOKEN=... PUBLIC_URL=https://buzzer.example.com bun server.ts
```

Point the Twilio number's voice webhook at `POST $PUBLIC_URL/twilio/voice`.

| Env | Default | |
|---|---|---|
| `TWILIO_AUTH_TOKEN` | (none) | Required; without it every webhook is refused. |
| `PUBLIC_URL` | `http://localhost:8080` | The URL Twilio calls; signatures are checked against it. |
| `PUBLIC_PORT` / `UI_PORT` | `8080` / `8081` | Publish only `PUBLIC_PORT` to the internet. |
| `DATA_DIR` | `.` | Where `buzzer.db` (SQLite) lives. |
| `OPEN_DIGITS` | `ww9ww9` | Twilio `<Play digits>`; each `w` waits half a second. Tune it for your intercom. |
| `GREETING`, `VOICE`, `LANGUAGE`, `TRIES` | `Hello! Who is it?`, `Polly.Joanna`, `en-US`, `2` | |
| `ELEVENLABS_API_KEY` | (none) | Turns on the amplified second listen (sends callers' audio to ElevenLabs). |
| `MAX_GAIN` | `40` | How far quiet audio is turned up. |
| `BUZZER_NUMBER` | (none) | Shown in the UI header. |

Bun only, no dependencies. MIT licensed.
