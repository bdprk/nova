// aedot as a magpie agent.
//
// magpie's Agents page shows an "aedot" row. Picking a model there writes that
// model, magpie's gateway address and a per-agent key into
// %USERPROFILE%\.aedot\config.env. aedot reads that file on startup (the
// user config wins over a project .env), so the selected model becomes its
// default model. Restart the desktop app or the local server to apply it.
//
// The aedot model catalog comes from the local pi config; the plugin supplies
// the gateway address and key so aedot talks to magpie directly.
export const agent = {
  id: "aedot",
  name: "aedot",
  aliases: ["aedot-desktop"],
  dir: "D:/用户/trevv/桌面/aedot",
  config: "C:/Users/trevv/.aedot/config.env",
  format: "env",
  model: "AEDOT_MODEL",
  notice:
    "aedot reads this file when the app or the local server starts. Restart aedot to use the new default model.",
}

export function connect({ gateway }) {
  return {
    AEDOT_PROVIDER: "magpie",
    AEDOT_BASE_URL: gateway.v1,
    AEDOT_API_KEY: gateway.key,
  }
}