# 5-minute live demo plan

## Before the slot (do all of this before walking in)

- [ ] Laptop charged; phones charged; **bring your own hotspot/router** (campus Wi-Fi may block phone↔laptop traffic).
- [ ] **Every phone: screen auto-lock / timeout set to 10 minutes** (rubric: a locked phone can drop its connection).
- [ ] The hotspot should be a **5th device** (or a pocket router). If it must be one of your 4 phones, never put
      that phone in airplane mode — the whole network would disappear.
- [ ] Full test run at least once **with the same laptop, phones and hotspot** you will use on the day.
- [ ] Laptop + 4 phones on that network. `npm start` running. Note the LAN URL.
- [ ] Firewall allows Node.js on the private network (test from one phone the day before *on the same network*).
- [ ] Every phone already registered and logged in (accounts persist in `data/chat.db`), on the General chat.
- [ ] Set the phones to different protocols: 2× WS-JSON, 1× WS-LCP, 1× HTTP/SSE (⚙︎ → protocol).
- [ ] Dashboard open on the laptop: `http://localhost:3000/dashboard`.
- [ ] `npm test` passed on the laptop (screenshot as backup).
- [ ] PDF + README are in the repo (a printed copy is no longer required); GitHub link ready; TA has access to the repo.

## Script (≈ 4 min, leaves 1 min buffer)

| Time | Who | Action | Grading item shown |
|---|---|---|---|
| 0:00 | M1 | Show terminal banner (LAN IP, QR) + dashboard: 4 active connections, 3 protocols | all clients connect · simultaneous connections · metrics |
| 0:30 | all | Everyone sends a message in **General**; point out that the phones use different protocols yet see each other | bi-directional exchange · protocols interoperate |
| 1:00 | M2 | Long message with emoji + new lines + "quotes" → appears identical everywhere | correct encapsulation |
| 1:20 | M3 | Phone B: **airplane mode ON** (the TA will use airplane mode, not our switch). Phone A sends B numbered messages "1", "2", "3". B: airplane mode OFF, **don't touch the app** → the messages appear by themselves within a second or two, each once, in order | offline sync, no manual refresh, no loss, no duplication |
| 2:10 | M3 | Point at the chat: each message exactly once, in order | no duplication |
| 2:20 | M4 | Kill one phone's browser/close the tab → dashboard shows the disconnect, others keep chatting | closed sockets handled gracefully |
| 2:40 | M4 | ＋ New group with 2 members → message there → the third phone does not see it | group chat (feature 2) |
| 3:10 | M1 | Log in on the laptop browser as one of the users → full history appears | registration + persistent history across devices (feature 1) |
| 3:30 | M2 | Switch a phone's protocol live (⚙︎) → still chatting; dashboard per-protocol table | multiple application protocols |
| 3:50 | M4 | ⚙︎ → Diagnostics → "Compare all 3" → RTT table | performance metrics |

## What the TA will test (rubric V1) — practise each one
- Every phone joins via URL/QR; one phone closes the app and rejoins; dashboard shows all connections.
- Airplane mode on B, A sends 2–3 messages, B back online without touching the app.
- Special characters: Arabic, quotes, `{}`, `|`, `\`, literal `\n` and `\t`, several lines → arrive exactly as typed.
- Numbered messages 1, 2, 3… with all online and with one phone in airplane mode → no gaps, no repeats.
- Silent phone A, B↔C chatting, a laptop browser joins at the same time; two phones send at the same instant.
- Message around the circle A→B→C→D→A (DMs); a third phone must not see a DM.
- Each protocol: send, receive, short airplane-mode reconnect (switch in ⚙︎); explain how B differs from A.
- Close a tab / airplane mode → other phones keep chatting; dashboard count drops within ~10 s.
- Registration: new user, wrong password rejected, second device shows full history, **restart the server
  (Ctrl+C, `npm start`) → no accepted message lost**.
- Group of ≥3: everyone receives; one member in airplane mode gets missed group messages exactly once;
  group messages never appear in 1-to-1 chats.

## If something goes wrong
- Phone can't load page → wrong network / firewall / client isolation → switch everyone to the hotspot.
- A phone shows "Offline · retrying" → it reconnects by itself; pulling the app to foreground triggers an immediate retry.
- Server crashed (should not happen) → `npm start` again; all data is in SQLite, phones re-sync automatically.
