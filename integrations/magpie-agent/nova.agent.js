// nova as a magpie agent.
//
// magpie's Agents page shows an "nova" row. Picking a model there writes that
// model, magpie's gateway address and a per-agent key into
// %USERPROFILE%\.nova\config.env. nova reads that file on startup (the
// user config wins over a project .env), so the selected model becomes its
// default model. Restart the desktop app or the local server to apply it.
//
// The nova model catalog comes from the local pi config; the plugin supplies
// the gateway address and key so nova talks to magpie directly.
export const agent = {
  id: "nova",
  name: "nova",
  aliases: ["nova-desktop"],
  dir: "D:/用户/trevv/桌面/nova",
  config: "C:/Users/trevv/.nova/config.env",
  format: "env",
  model: "NOVA_MODEL",
  notice:
    "nova reads this file when the app or the local server starts. Restart nova to use the new default model.",
}

export function connect({ gateway }) {
  return {
    NOVA_PROVIDER: "magpie",
    NOVA_BASE_URL: gateway.v1,
    NOVA_API_KEY: gateway.key,
  }
}