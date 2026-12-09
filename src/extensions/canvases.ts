import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { CanvasEntry } from "../docs.ts";
import { CanvasError, createCanvas, listCanvases, MAX_CANVAS_BYTES } from "../canvases/canvas.ts";

/**
 * Canvases: pages the agent builds for the owner to keep using.
 *
 * The stored artifact is an ordinary workspace file, so the existing file tools,
 * approvals, backup and delete paths all apply to it. This extension only adds
 * the two operations that make a canvas a product surface: create one with the
 * offline policy baked in, and list the ones that exist.
 */

function errorResult(text: string) {
  return { isError: true, output: [{ type: "text" as const, text }] };
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp));
}

export function createCanvasExtension(workspaceDir: string) {
  return defineExtension({
    name: "nova-canvases",
    sections: [
      section("canvases", () => {
        return [
          "A canvas is a small, self-contained HTML page you build for the person and store in their workspace under canvases/.",
          "Use a canvas when the result is something they will keep using: a dashboard, calculator, checklist, chart, tracker, or interactive report. Use write_file for plain notes and code.",
          "Keep the page offline: inline CSS, inline JavaScript, inline SVG, and data: images only. External scripts, fonts, stylesheets, images and network calls are blocked by the page policy, so a canvas that depends on them renders broken.",
          "Do not put passwords, API keys, tokens, or private keys in a canvas.",
          "Create one with create_canvas; list existing ones with list_canvases. Creating never overwrites: a repeated title becomes a new canvas with a suffix.",
          "A canvas is shown in a sandboxed frame. It cannot read the app, call nova's API, or send data anywhere.",
        ].join("\n");
      }),
    ],
    tools: [
      defineTool({
        name: "create_canvas",
        description:
          "Create a self-contained HTML canvas (dashboard, calculator, checklist, chart, tracker) in the workspace. The page must work offline with inline CSS/JS and data: images only.",
        parameters: obj({
          title: str({ description: "Short human title, shown on the card and in the Canvas drawer.", minLength: 1, maxLength: 120 }),
          html: str({
            description:
              "The page. Either a complete HTML document or a fragment to place in the body. Inline styles and scripts are allowed; external resources and network calls are blocked.",
            minLength: 1,
            maxLength: MAX_CANVAS_BYTES,
          }),
          description: opt(str({ description: "One line about what the canvas is for, shown on its card.", maxLength: 300 })),
        }),
        // A replay would write a second file and a second card; the first write
        // is already durable on disk even if the process dies before the entry.
        replay: "unsafe",
        execute: async (args, api, context) => {
          try {
            const canvas = await createCanvas(workspaceDir, {
              title: args.title,
              html: args.html,
              description: args.description,
            });
            await api.commit(async (tx) => {
              await tx.appendEntry(CanvasEntry, api.conversationId, {
                data: {
                  id: canvas.id,
                  title: canvas.title,
                  path: canvas.path,
                  at: api.now(),
                  ...(args.description ? { description: args.description } : {}),
                },
              });
            }, context);
            return {
              output: [
                {
                  type: "text",
                  text: [
                    `Created canvas "${canvas.title}" at ${canvas.path} (${Math.round(canvas.bytes / 1024)} KB).`,
                    "It is available from the Canvas drawer and as a card in this conversation.",
                    "Tell the person what it does and how to open it; do not paste its HTML into the chat.",
                  ].join("\n"),
                },
              ],
              details: { id: canvas.id, path: canvas.path, bytes: canvas.bytes },
            };
          } catch (error) {
            if (error instanceof CanvasError) return errorResult(error.message);
            throw error;
          }
        },
      }),
      defineTool({
        name: "list_canvases",
        description: "List the canvases this account has, newest first, with their title, path, size and update time.",
        parameters: obj({}),
        execute: async () => {
          const items = await listCanvases(workspaceDir);
          if (items.length === 0) {
            return { output: [{ type: "text", text: "No canvases yet." }], details: { count: 0 } };
          }
          const lines = items.map(
            (item) => `- ${item.title} [${item.id}] — ${item.path}, ${Math.round(item.bytes / 1024)} KB, updated ${formatTime(item.updatedAt)}`,
          );
          return { output: [{ type: "text", text: lines.join("\n") }], details: { count: items.length } };
        },
      }),
    ],
  });
}