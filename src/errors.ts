/**
 * Error types shared across modules.
 *
 * These live outside `host.ts` so that lower layers (channels, mcp, skills)
 * can signal "not found" without importing the host and creating a cycle.
 */

export class NotFoundError extends Error {}

export class ForbiddenError extends Error {}

export class ConflictError extends Error {}
