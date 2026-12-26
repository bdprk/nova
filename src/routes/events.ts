import { sendEvent, sendJson, sseStart } from "../http.ts";
import { withCancel } from "@earendil-works/chord/context";
import type { JsonObject, Observation, Observer } from "@earendil-works/pi-durable";
import {
  ApprovalsDoc,
  ChatsDoc,
  FeedbackDoc,
  InboxDoc,
  GoalsDoc,
  MemoryDoc,
  NotificationsDoc,
  RemindersDoc,
  RoutinesDoc,
  type ApprovalsState,
  type ChatsState,
  type GoalsState,
  type MemoryState,
  type NotificationsState,
  type RemindersState,
  type RoutinesState,
} from "../docs.ts";
import type { FeedbackState } from "../feedback/types.ts";
import { UsageDoc, type UsageLedgerState } from "../usage/ledger.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/** The recent JSONL events the admin panel shows. */
export const handleEventLog: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { res, url, method, path } = request;
  if (method !== "GET" || path !== "/api/events/log") return false;
  const limit = Number(url.searchParams.get("limit") ?? "200");
  sendJson(res, 200, {
    events: await host.events.readRecent(Number.isFinite(limit) ? limit : 200),
    path: host.events.path,
  });
  return true;
};

/**
 * One SSE stream carrying every session document the client renders live.
 *
 * Each document is attached at its current value and then re-sent on every
 * commit that changes it, so a drawer does not poll. The management here is
 * deliberately boring: one heartbeat, one detach list, one cleanup.
 */
export const handleEventsStream: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { res, method, path } = request;
  if (method !== "GET" || path !== "/api/events") return false;

  const scope = withCancel(host.context);

  sseStart(res);
  let closed = false;
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": ping\n\n");
  }, 20_000);
  const detachers: Array<() => void> = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    scope.cancel("client disconnected");
    for (const detach of detachers) detach();
  };
  res.on("close", cleanup);
  res.on("error", cleanup);

  const attach = async <T extends JsonObject>(
    kind: string,
    start: (observer: Observer<T>) => Promise<Observation<T> | undefined>,
  ) => {
    const observer: Observer<T> = {
      advance(call) {
        if (closed || call.kind !== "value") return;
        sendEvent(res, "doc", { kind, value: call.value });
      },
      end() {
        sendEvent(res, "end", { kind });
      },
    };
    const observation = await start(observer);
    if (observation) {
      sendEvent(res, "doc", { kind, value: observation.value });
      detachers.push(observation.detach);
    }
  };

  await Promise.all([
    attach<ChatsState>(ChatsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(ChatsDoc, observer, scope.context),
    ),
    attach<RemindersState>(RemindersDoc.definition.kind, (observer) =>
      host.harness.observeDoc(RemindersDoc, observer, scope.context),
    ),
    attach<NotificationsState>(NotificationsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(NotificationsDoc, observer, scope.context),
    ),
    attach<RoutinesState>(RoutinesDoc.definition.kind, (observer) =>
      host.harness.observeDoc(RoutinesDoc, observer, scope.context),
    ),
    attach<ApprovalsState>(ApprovalsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(ApprovalsDoc, observer, scope.context),
    ),
    attach<MemoryState>(MemoryDoc.definition.kind, (observer) =>
      host.harness.observeDoc(MemoryDoc, observer, scope.context),
    ),
    attach<GoalsState>(GoalsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(GoalsDoc, observer, scope.context),
    ),
    // The usage ledger is a document too, so the cost panel updates live
    // instead of needing a poll after each run.
    attach<UsageLedgerState>(UsageDoc.definition.kind, (observer) =>
      host.harness.observeDoc(UsageDoc, observer, scope.context),
    ),
    attach<import("../inbox/service.ts").InboxState>(InboxDoc.definition.kind, (observer) =>
      host.harness.observeDoc(InboxDoc, observer, scope.context),
    ),
    attach<FeedbackState>(FeedbackDoc.definition.kind, (observer) =>
      host.harness.observeDoc(FeedbackDoc, observer, scope.context),
    ),
  ]);

  return true;
};