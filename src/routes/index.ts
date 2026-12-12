import { handleBots, handleChannels } from "./bots.ts";
import { handleCanvases } from "./canvases.ts";
import { handleConversations } from "./conversations.ts";
import { handleEventLog, handleEventsStream } from "./events.ts";
import { handleFeedback } from "./feedback.ts";
import { handleBootstrap, handleHealth } from "./health.ts";
import { handleInbox } from "./inbox.ts";
import { handleMcp } from "./mcp.ts";
import { handleMemory } from "./memory.ts";
import { handleSettings } from "./settings.ts";
import { handleSkills } from "./skills.ts";
import { runFirstMatch, type RouteHandler } from "./types.ts";
import { handleWork } from "./work.ts";
import { handleWorkspace } from "./workspace.ts";

/**
 * The account-scoped API surface, in dispatch order.
 *
 * Order matters: this is a first-match chain, not a router with a priority
 * table. Fixed paths come before the modules that match a wildcard, and
 * `settings` (which owns `/api/policy`, `/api/goals`, `/api/persona`) runs
 * before `bots` so `/api/bots` is never read as a goal id. A new module goes
 * where its most specific path belongs, not at the end.
 */
export const ROUTE_MODULES: readonly RouteHandler[] = [
  handleHealth,
  handleBootstrap,
  handleEventsStream,
  handleEventLog,
  handleFeedback,
  handleConversations,
  handleMemory,
  handleWork,
  handleInbox,
  handleWorkspace,
  handleCanvases,
  handleSkills,
  handleMcp,
  handleSettings,
  handleBots,
  handleChannels,
];

export { runFirstMatch };
export type { RouteDeps, RouteHandler, RouteRequest } from "./types.ts";