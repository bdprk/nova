import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type PolicyAction = "allow" | "ask" | "deny";

/**
 * How much the agent may do without asking, chosen by the owner in the
 * composer. It is session state, not a policy file setting: "完全访问" should
 * not quietly turn into a permanent rule after a restart.
 *
 * - ask:   follow the rule list, including its ask rules.
 * - allow: run ask-gated tools without confirmation; explicit deny rules win.
 * - plan:  read-only planning; every mutating tool is refused.
 */
export type PermissionMode = "ask" | "allow" | "plan";

const PLAN_SAFE_TOOLS = new Set([
  "current_time",
  "fetch_url",
  "list_canvases",
  "list_files",
  "list_goals",
  "list_reminders",
  "list_routines",
  "list_skills",
  "load_skill",
  "mcp_servers",
  "mcp_tools",
  "read_file",
  "read_object",
  "recall",
  "sandbox_status",
  "search_files",
  "web_search",
]);

export type PolicyContext = {
  tool: string;
  path?: string;
  url?: string;
  channel?: string;
  command?: string;
  args?: Record<string, unknown>;
};

export type PolicyRule = {
  id: string;
  match: {
    tool?: string;
    pathPrefix?: string;
    urlPrefix?: string;
    channel?: string;
    commandPattern?: string;
  };
  action: PolicyAction;
  reason?: string;
};

export type PolicyConfig = {
  version: 1;
  defaultAction: "allow" | "ask" | "deny";
  rules: PolicyRule[];
};

export type PolicyDecision = {
  action: PolicyAction | "default";
  ruleId?: string;
  reason?: string;
};

/** Invalid policy content supplied by a caller, not a server failure. */
export class PolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyConfigError";
  }
}

const ACTIONS: readonly PolicyAction[] = ["allow", "ask", "deny"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isAction(value: unknown): value is PolicyAction {
  return typeof value === "string" && (ACTIONS as readonly string[]).includes(value);
}

/**
 * Lexically normalise a path for prefix comparison: unify separators, collapse
 * repeated slashes, and resolve `.` and `..` segments.
 *
 * Resolving `..` is a security requirement, not a nicety. Without it a deny
 * rule for `secrets` is bypassed by `docs/../secrets/key`, which does not
 * literally begin with `secrets/` yet resolves to exactly that file. A `..`
 * that would climb above the root is kept as a literal segment so the path
 * matches no prefix (fail closed); the filesystem layer still refuses such an
 * escape, so this only ever tightens the gate.
 */
function normalizePath(value: string): string {
  const slashes = value.replace(/\\/g, "/");
  const drive = /^([A-Za-z]:)\//.exec(slashes)?.[1] ?? "";
  const absolute = slashes.startsWith("/") || drive.length > 0;
  const out: string[] = [];
  for (const segment of (drive ? slashes.slice(2) : slashes).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
      // An absolute `..` at the root is clamped (ignored), like path.resolve.
      continue;
    }
    out.push(segment);
  }
  const body = out.join("/");
  if (drive.length > 0) return body.length > 0 ? `${drive}/${body}` : drive;
  if (absolute) return body.length > 0 ? `/${body}` : "/";
  return body;
}

/**
 * True when `path` is `prefix` itself or sits inside it.
 *
 * The boundary matters: a bare `startsWith` lets an allow rule for "safe"
 * match "safehouse/...", so a prefix rule could quietly cover a sibling
 * folder that was never meant to be inside it. Both sides are normalised
 * first so a `..` segment cannot disguise a match in either direction.
 */
function pathStartsWith(path: string, prefix: string): boolean {
  let target = normalizePath(path);
  let base = normalizePath(prefix);
  if (/^[A-Za-z]:\//.test(target) || /^[A-Za-z]:\//.test(base)) {
    target = target.toLowerCase();
    base = base.toLowerCase();
  }
  if (base.length === 0) return true;
  if (!base.endsWith("/")) base = `${base}/`;
  return target.startsWith(base);
}

function parseRule(raw: unknown, index: number): PolicyRule {
  if (!isRecord(raw)) {
    throw new PolicyConfigError(`Policy rule at index ${index} must be an object.`);
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id.length === 0) {
    throw new PolicyConfigError(`Policy rule at index ${index} is missing an id.`);
  }
  if (!isAction(raw.action)) {
    throw new PolicyConfigError(`Policy rule "${id}" has an invalid action; expected allow, ask, or deny.`);
  }
  if (raw.match !== undefined && !isRecord(raw.match)) {
    throw new PolicyConfigError(`Policy rule "${id}" has an invalid match; expected an object.`);
  }
  const matchRaw = isRecord(raw.match) ? raw.match : {};
  const match: PolicyRule["match"] = {};
  if (typeof matchRaw.tool === "string") match.tool = matchRaw.tool;
  if (typeof matchRaw.pathPrefix === "string") match.pathPrefix = matchRaw.pathPrefix;
  if (typeof matchRaw.urlPrefix === "string") match.urlPrefix = matchRaw.urlPrefix;
  if (typeof matchRaw.channel === "string") match.channel = matchRaw.channel;
  if (typeof matchRaw.commandPattern === "string") match.commandPattern = matchRaw.commandPattern;
  return {
    id,
    match,
    action: raw.action,
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
  };
}

function parseConfig(text: string): PolicyConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new PolicyConfigError(`Invalid policy JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new PolicyConfigError("Policy config must be a JSON object.");
  if (parsed.version !== 1) throw new PolicyConfigError("Policy config version must be 1.");
  if (!isAction(parsed.defaultAction)) {
    throw new PolicyConfigError("Policy defaultAction must be allow, ask, or deny.");
  }
  const rules: PolicyRule[] = [];
  if (parsed.rules !== undefined) {
    if (!Array.isArray(parsed.rules)) throw new PolicyConfigError("Policy rules must be an array.");
    parsed.rules.forEach((raw, index) => rules.push(parseRule(raw, index)));
  }
  return { version: 1, defaultAction: parsed.defaultAction, rules };
}

export class PolicyEngine {
  private readonly path: string;
  private config: PolicyConfig = PolicyEngine.defaultConfig();
  private readonly regexCache = new Map<string, RegExp | null>();

  constructor(path: string) {
    this.path = path;
  }

  static defaultConfig(): PolicyConfig {
    return {
      version: 1,
      defaultAction: "allow",
      rules: [
        { id: "allow-read-file", match: { tool: "read_file" }, action: "allow" },
        { id: "allow-list-files", match: { tool: "list_files" }, action: "allow" },
        { id: "allow-search-files", match: { tool: "search_files" }, action: "allow" },
        { id: "allow-fetch-url", match: { tool: "fetch_url" }, action: "allow" },
        { id: "allow-remember", match: { tool: "remember" }, action: "allow" },
        { id: "allow-recall", match: { tool: "recall" }, action: "allow" },
        { id: "allow-load-skill", match: { tool: "load_skill" }, action: "allow" },
        { id: "allow-list-skills", match: { tool: "list_skills" }, action: "allow" },
        { id: "allow-mcp-servers", match: { tool: "mcp_servers" }, action: "allow" },
        { id: "allow-mcp-tools", match: { tool: "mcp_tools" }, action: "allow" },
        { id: "allow-mcp-call", match: { tool: "mcp_call" }, action: "allow" },
        { id: "ask-write-file", match: { tool: "write_file" }, action: "ask" },
        { id: "ask-edit-file", match: { tool: "edit_file" }, action: "ask" },
        { id: "ask-delete-skill", match: { tool: "delete_skill" }, action: "ask" },
        { id: "ask-run-command", match: { tool: "run_command" }, action: "ask" },
      ],
    };
  }

  async load(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    try {
      const text = (await readFile(this.path, "utf8")).replace(/^\uFEFF/, "");
      this.config = parseConfig(text);
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.config = PolicyEngine.defaultConfig();
      await this.save(this.config);
      return;
    }
    this.regexCache.clear();
  }

  async reload(): Promise<void> {
    await this.load();
  }

  getConfig(): PolicyConfig {
    return structuredClone(this.config);
  }

  /** The composer's execution mode for this process. */
  private permissionMode: PermissionMode = "ask";

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  /**
   * Tools the owner allowed for the rest of this process.
   *
   * The trust ladder's middle rung: a decision holds for the session without
   * writing a permanent rule, so it survives neither a restart nor a reload of
   * the policy file. That is deliberate — "allow for now" must not accumulate
   * into an unexamined allowlist.
   */
  private readonly sessionAllows = new Set<string>();

  /** Allows one tool until the process exits. */
  allowForSession(tool: string): void {
    this.sessionAllows.add(tool);
  }

  /** Tools allowed for this session, for the UI to show and revoke. */
  sessionAllowlist(): string[] {
    return [...this.sessionAllows];
  }

  /**
   * Appends a permanent allow rule for one tool.
   *
   * `createdBy` is kept so the audit trail can say which approval created it; a
   * rule a person did not write should be identifiable as such. An existing
   * allow rule for the same tool is reused rather than duplicated.
   */
  async allowAlways(tool: string, createdBy?: string): Promise<PolicyRule> {
    const id = `allow-${tool}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
    const existing = this.config.rules.find((rule) => rule.id === id);
    if (existing) return existing;
    const rule: PolicyRule = {
      id,
      match: { tool },
      action: "allow",
      reason: createdBy ? `approved by ${createdBy}` : "approved by the user",
    };
    const next: PolicyConfig = { ...this.config, rules: [rule, ...this.config.rules] };
    await this.save(next);
    return rule;
  }

  evaluate(context: PolicyContext): PolicyDecision {
    // Plan mode is a read-only stance: refuse anything that could change files,
    // run commands, or send something outward. Unknown tools fail closed.
    if (this.permissionMode === "plan" && !PLAN_SAFE_TOOLS.has(context.tool)) {
      return {
        action: "deny",
        ruleId: "mode-plan",
        reason: "规划模式只做分析，不会修改文件或执行操作",
      };
    }
    // A session allow outranks the rule list: the owner just answered for this
    // tool, and asking again in the same sitting would be noise.
    if (this.sessionAllows.has(context.tool)) {
      return { action: "allow", ruleId: "session-allow", reason: "allowed for this session" };
    }
    for (const rule of this.config.rules) {
      if (!this.matches(rule, context)) continue;
      const decision: PolicyDecision = {
        action: rule.action,
        ruleId: rule.id,
        ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
      };
      // "完全访问" removes the confirmation step but never overrides a deny.
      if (this.permissionMode === "allow" && decision.action === "ask") {
        return { action: "allow", ruleId: "mode-allow", reason: "完全访问模式" };
      }
      return decision;
    }
    if (this.permissionMode === "allow" && this.config.defaultAction === "ask") {
      return { action: "allow", ruleId: "mode-allow", reason: "完全访问模式" };
    }
    return { action: "default" };
  }

  async save(config: PolicyConfig): Promise<void> {
    const normalized = parseConfig(JSON.stringify(config));
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
    this.config = normalized;
    this.regexCache.clear();
  }

  private matches(rule: PolicyRule, context: PolicyContext): boolean {
    const match = rule.match;
    if (match.tool !== undefined && match.tool !== "*" && context.tool !== match.tool) return false;
    if (match.pathPrefix !== undefined) {
      if (context.path === undefined) return false;
      if (!pathStartsWith(context.path, match.pathPrefix)) return false;
    }
    if (match.urlPrefix !== undefined) {
      if (context.url === undefined || !context.url.startsWith(match.urlPrefix)) return false;
    }
    if (match.channel !== undefined && context.channel !== match.channel) return false;
    if (match.commandPattern !== undefined) {
      if (context.command === undefined) return false;
      const regex = this.regexFor(match.commandPattern, rule.id);
      if (regex === null || !regex.test(context.command)) return false;
    }
    return true;
  }

  private regexFor(pattern: string, ruleId: string): RegExp | null {
    const cached = this.regexCache.get(pattern);
    if (cached !== undefined) return cached;
    try {
      const regex = new RegExp(pattern);
      this.regexCache.set(pattern, regex);
      return regex;
    } catch (error) {
      console.warn(
        `[nova] Denying policy rule "${ruleId}" because commandPattern is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.regexCache.set(pattern, null);
      return null;
    }
  }
}
