# Magpie agent plugin for nova

This small Magpie plugin adds **nova** to Magpie's Agents list, so its default model can be picked from the same model dropdown as Codex, Pi, ZCode and the others.

## How it works

```
Magpie Agents page
  └── nova row
        └── writes C:\Users\trevv\.nova\config.env
              NOVA_PROVIDER=magpie
              NOVA_MODEL=officeace/deepseek-v4.1-flash
              NOVA_BASE_URL=http://127.0.0.1:3425/v1
              NOVA_API_KEY=<per-agent key>
                    │
                    ▼
nova startup reads ~/.nova/config.env (user config beats project .env)
  └── uses the selected model as the default for the root chat and new chats
```

The model catalog still comes from the local pi config (`~/.pi/agent/models.json`); the gateway address and key come from Magpie.

## Install

```bash
magpie plugin add "D:/用户/trevv/桌面/nova/integrations/magpie-agent"
magpie ls | grep nova
```

Then open Magpie's Agents page: an **nova** row appears. Pick a model there, or use the CLI:

```bash
magpie nova officeace/deepseek-v4.1-flash
```

Magpie writes `%USERPROFILE%\.nova\config.env`. Restart the nova desktop app (or the local Node server) once to apply it.

## Disconnect

`magpie nova disconnect` restores the config keys Magpie added.

## Notes

- The plugin's `dir` points at `D:/用户/trevv/桌面/nova`; change it if the project moves.
- The plugin config path is `C:/Users/trevv/.nova/config.env`. It is intentionally outside the repository so model choices survive code updates.
- nova's own config precedence: shell environment > `~/.nova/config.env` > project `.env` > `nova.config.json`.