# Magpie agent plugin for aedot

This small Magpie plugin adds **aedot** to Magpie's Agents list, so its default model can be picked from the same model dropdown as Codex, Pi, ZCode and the others.

## How it works

```
Magpie Agents page
  └── aedot row
        └── writes C:\Users\trevv\.aedot\config.env
              AEDOT_PROVIDER=magpie
              AEDOT_MODEL=officeace/deepseek-v4.1-flash
              AEDOT_BASE_URL=http://127.0.0.1:3425/v1
              AEDOT_API_KEY=<per-agent key>
                    │
                    ▼
aedot startup reads ~/.aedot/config.env (user config beats project .env)
  └── uses the selected model as the default for the root chat and new chats
```

The model catalog still comes from the local pi config (`~/.pi/agent/models.json`); the gateway address and key come from Magpie.

## Install

```bash
magpie plugin add "D:/用户/trevv/桌面/aedot/integrations/magpie-agent"
magpie ls | grep aedot
```

Then open Magpie's Agents page: an **aedot** row appears. Pick a model there, or use the CLI:

```bash
magpie aedot officeace/deepseek-v4.1-flash
```

Magpie writes `%USERPROFILE%\.aedot\config.env`. Restart the aedot desktop app (or the local Node server) once to apply it.

## Disconnect

`magpie aedot disconnect` restores the config keys Magpie added.

## Notes

- The plugin's `dir` points at `D:/用户/trevv/桌面/aedot`; change it if the project moves.
- The plugin config path is `C:/Users/trevv/.aedot/config.env`. It is intentionally outside the repository so model choices survive code updates.
- aedot's own config precedence: shell environment > `~/.aedot/config.env` > project `.env` > `aedot.config.json`.