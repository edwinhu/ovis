import type { ClientMessage, ServerMessage } from "../../../../packages/protocol/protocol.ts";
import { promptSet } from "../../../../packages/protocol/secret-prompt.ts";
import { missingSubmitFeature, submitFrame, SUBMIT_TIMEOUT_MS } from "../../../../packages/protocol/submit.ts";
import type { SubmitDelivery, SubmitResult, SubmitSelection } from "./ws.ts";
import { owned } from "./wsInput.ts";
import { PROBE_TIMEOUT_MS, type SocketPorts, type SocketState } from "./wsState.ts";

/**
 * Submits, pending actions, inserts and secrets over the socket's state (wsState.ts): each request's frame, the
 * receipt that settles it and the deadline that gives it up. HerdrSocket's public methods of the same names call these.
 */

const FEATURES_WAIT_MS = 2000;
/** how long a draft send whose receipt a dropped connection lost waits for a later connection to look it up */
export const LOOKUP_WAIT_MS = 10_000;
/** how soon a lookup the bridge answered `pending` (still typing it) is asked again */
const LOOKUP_RETRY_MS = 500;

export const DISCONNECTED: SubmitResult = { ok: false, code: "disconnected", message: "the connection dropped before the pane confirmed this message" };
const NOT_TRANSMITTED: SubmitResult = { ok: false, code: "not_transmitted", message: "the connection dropped before this message was sent" };
const CAPABILITIES_UNKNOWN: SubmitResult = { ok: false, code: "capabilities_unknown", message: "this PC has not said yet what it supports; nothing was sent" };

export function submit(conn: SocketState, ports: SocketPorts, paneId: string, text: string, payload: string, typed = false, delivery: SubmitDelivery = "immediate", clearDraft?: string, sendAnyway = false, resendId?: string, generation?: number, agentOnly = false, holdOnly = false, commandKey?: string, onSent?: () => void, selection?: SubmitSelection): Promise<SubmitResult> | null {
  const socket = conn.socket;
  if (!ports.connected() || socket === null || conn.mode === "observe") return null;
  if (resendId !== undefined && sendAnyway) return Promise.resolve({ ok: false, code: "invalid_delivery", message: "Use a held-copy resend id only for an immediate chat message" });
  return owned(conn, async (): Promise<SubmitResult> => {
    await Promise.race([conn.featuresSeen, new Promise((resolve) => window.setTimeout(resolve, FEATURES_WAIT_MS))]);
    // a liveness probe in flight is waited out: nothing is sent on a socket that may be dead
    if (!(await ports.probeSettled(socket))) { traceRefusal(ports, undefined, "not_transmitted"); return NOT_TRANSMITTED; }
    if (conn.mode === "observe") return { ok: false, code: "read_only", message: "Observe connections cannot submit messages." };
    // the wait ended before the bridge said what it takes: one that takes `submit` would get the
    // message as raw typed input, past every check it makes before typing (#1591), so nothing is sent
    if (!conn.featuresKnown) return CAPABILITIES_UNKNOWN;
    if (selection && !selection.current()) return { ok: false, code: "pending_target_changed", message: "The selected conversation changed. Nothing was sent." };
    if (delivery === "hold" && !ports.canHoldMessages()) {
      if (holdOnly) return { ok: false, code: "pending_hold_unsupported", message: "Update this PC to hold messages. Nothing was sent." };
      delivery = "queue";
    }
    const queueAgent = typeof delivery === "object" && conn.features.has("agent-only") ? delivery.queueAgent : undefined;
    if (typeof delivery === "object") delivery = "queue";
    const options = {
      delivery: delivery === "immediate" ? undefined : delivery, queueAgent,
      payload, typed, clearDraft, sendAnyway, resendId, generation, commandKey,
      agentOnly: agentOnly || queueAgent !== undefined || (selection?.expectedTarget !== undefined && !selection.openCode),
      expectedTarget: delivery === "immediate" && resendId === undefined ? selection?.expectedTarget : undefined,
      pendingTarget: delivery !== "immediate" || resendId !== undefined ? selection?.expectedTarget : undefined,
    };
    const missing = missingSubmitFeature(conn.features, options);
    if (missing && selection?.expectedTarget !== undefined) return { ok: false, code: "session_target_unsupported", message: "This PC cannot send to the selected conversation. Nothing was sent." };
    if (missing && delivery === "queue" && missing !== "agent-only") return { ok: false, code: "pending_input_unsupported", message: "Update this PC to queue messages." };
    // an older bridge ignores agent_only and would type the message into whatever is in front, a shell too
    if (agentOnly && missing) return { ok: false, code: "agent_only_unsupported", message: "Update this PC to send comments on a reply. Nothing was sent." };
    if (missing === "submit") {
      if (clearDraft !== undefined || sendAnyway) return { ok: false, code: "unsupported", message: "Update this PC to clear a terminal draft before sending. Nothing was sent." };
      ports.rawSend({ type: "input", pane_id: paneId, text: `${payload}\r` });
      onSent?.();
      return { ok: true, unconfirmed: true };
    }
    return submitRequest(conn, ports, submitFrame(conn.nextSubmit++, paneId, text, options), onSent);
  });
}

export function pendingAction(conn: SocketState, ports: SocketPorts, paneId: string, pendingId: string, action: "steer" | "discard", generation?: number, withdrawalOnly = false, onSent?: () => void): Promise<SubmitResult> | null {
  const socket = conn.socket;
  if (!ports.connected() || socket === null || conn.mode === "observe") return null;
  return owned(conn, async (): Promise<SubmitResult> => {
    await Promise.race([conn.featuresSeen, new Promise((resolve) => window.setTimeout(resolve, FEATURES_WAIT_MS))]);
    if (!(await ports.probeSettled(socket))) return NOT_TRANSMITTED;
    if (conn.mode === "observe") return { ok: false, code: "read_only", message: "Observe connections cannot change pending messages." };
    if (!ports.canQueueMessages()) return { ok: false, code: "pending_input_unsupported", message: "Update this PC to manage pending messages." };
    return submitRequest(conn, ports, { type: "pending-action", id: conn.nextSubmit++, pane_id: paneId, pending_id: pendingId, action,
      ...(generation !== undefined ? { resend_generation: generation } : {}), launch_ended: true, ...(withdrawalOnly ? { withdrawal_only: true as const } : {}) }, onSent);
  });
}

export function insert(conn: SocketState, ports: SocketPorts, paneId: string, text: string): Promise<SubmitResult> | null {
  const socket = conn.socket;
  if (!ports.connected() || socket === null || conn.mode === "observe") return null;
  // the pane's input as it was when the user tapped Insert: a detach and reattach (or a role change and
  // back) during the waits below would carry this draft into an attachment it was not meant for
  const lease = ports.inputLease(paneId);
  return owned(conn, async (): Promise<SubmitResult> => {
    await Promise.race([conn.featuresSeen, new Promise((resolve) => window.setTimeout(resolve, FEATURES_WAIT_MS))]);
    if (!(await ports.probeSettled(socket))) return NOT_TRANSMITTED;
    if (conn.mode === "observe") return { ok: false, code: "read_only", message: "Observe connections cannot type into the pane." };
    if (ports.inputLease(paneId) !== lease) return { ok: false, code: "input_not_ready", message: "Terminal input changed before the text left. Nothing was sent." };
    if (!conn.featuresKnown) return CAPABILITIES_UNKNOWN;
    if (!conn.features.has("terminal-insert")) return { ok: false, code: "unsupported", message: "Update this PC to insert text without Enter. Nothing was sent." };
    if (!conn.inputReady.has(paneId)) return { ok: false, code: "input_not_ready", message: "Terminal input is not ready. Nothing was sent." };
    return submitRequest(conn, ports, { type: "insert", id: conn.nextSubmit++, pane_id: paneId, text });
  });
}

/** Only an acknowledgement callback is retained, never a frame to resend. */
function submitRequest(conn: SocketState, ports: SocketPorts, message: Extract<ClientMessage, { type: "submit" | "pending-action" | "insert" }>, onSent?: () => void): Promise<SubmitResult> {
  const id = message.id;
  // only a draft sent at once is looked up after a drop: a queued one's receipt carries a copy only a resend recovers
  const lookedUp = message.type === "submit" && message.delivery === undefined && message.resend_id === undefined && message.command_key !== undefined;
  conn.requests.set(id, { type: message.type, paneId: message.pane_id, ...(message.type === "submit" ? { queued: message.delivery === "queue" || message.delivery === "hold" } : message.type === "pending-action" ? { pendingId: message.pending_id } : {}),
    ...(lookedUp ? { commandKey: message.command_key } : {}) });
  const result = new Promise<SubmitResult>((resolve) => {
    conn.submits.set(id, resolve);
    window.setTimeout(() => {
      if (!conn.submits.delete(id)) return;
      conn.requests.delete(id);
      ports.trace.record("submit_timeout", { request_id: id, error: "timeout" }, true);
      resolve({ ok: false, code: "timeout", message: "the pane did not confirm this request in time" });
    }, SUBMIT_TIMEOUT_MS);
  });
  try {
    ports.rawSend(message);
    ports.trace.record("submit_sent", { request_id: id });
    // a socket silent since the request left may be half-open (a network that dropped without a
    // close): ask it now rather than at the idle check, up to IDLE_PROBE_MS away
    const socket = conn.socket;
    const sentAt = Date.now();
    window.setTimeout(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (conn.submits.has(id) && conn.socket === socket && conn.lastFrameAt <= sentAt) ports.probe();
    }, PROBE_TIMEOUT_MS);
  } catch {
    traceRefusal(ports, id, "not_transmitted");
    conn.submits.get(id)?.(NOT_TRANSMITTED);
    conn.submits.delete(id);
    conn.requests.delete(id);
    return result;
  }
  onSent?.();
  return result;
}

export function typesSecret(conn: SocketState, prompt: string): boolean {
  // not a bridge from before `submit`, which is told to update instead (sendSecret)
  return conn.featuresKnown && conn.features.has("submit") && !takesPrompt(conn, prompt);
}

/**
 * Whether this bridge takes a `secret` at `prompt`: one every bridge with masked input reads, or one of a set of
 * prompts it lists. `secret-prompts-2` is #3566's set, `secret-prompts-3` everything packages/protocol/secret-prompt.ts reads now.
 */
function takesPrompt(conn: SocketState, prompt: string): boolean {
  const set = promptSet(prompt);
  return set === 1 || conn.features.has("secret-prompts-3") || (set === 2 && conn.features.has("secret-prompts-2"));
}

export function sendSecret(conn: SocketState, ports: SocketPorts, paneId: string, prompt: string, secret: string, shown: () => boolean): Promise<SubmitResult> | null {
  const socket = conn.socket;
  if (!ports.connected() || socket === null || conn.mode === "observe") return null;
  // the pane's input as it was when the field was sent, as insert reads it
  const lease = ports.inputLease(paneId);
  // owned from acceptance to its outcome as every action is (the action holds no part of the value)
  return owned(conn, async (): Promise<SubmitResult> => {
    // right after a reconnect the terminal's output can arrive before the frame that says
    // whether the server takes masked input: wait for it, as a submit does
    await Promise.race([conn.featuresSeen, new Promise((resolve) => window.setTimeout(resolve, FEATURES_WAIT_MS))]);
    if (!(await ports.probeSettled(socket))) { secret = ""; return DISCONNECTED; }
    if (promptSet(prompt) !== 1) {
      // the wait ended before the bridge said what it takes: one that takes the prompt checks its own screen, so
      // nothing is typed past it
      if (!conn.featuresKnown) { secret = ""; return CAPABILITIES_UNKNOWN; }
      if (!takesPrompt(conn, prompt)) {
        // a bridge from before `submit`: a message sent to it leaves no request here (submit answers unconfirmed), so
        // the check below would not see one still on its way to the pane
        if (!conn.features.has("submit")) { secret = ""; return { ok: false, code: "unsupported", message: "Update this PC to use masked input." }; }
        if ([...conn.requests.values()].some((request) => request.paneId === paneId)) { secret = ""; return { ok: false, code: "pane_busy", message: "Check the terminal before trying again." }; }
        if (ports.inputLease(paneId) !== lease || !shown()) { secret = ""; return { ok: false, code: "prompt_changed", message: "Check the terminal before trying again." }; }
        // Enter in a frame of its own, as the input line's Enter is sent: a mirrored pane's shell may not take a `\r`
        // inside the text for it. No passphrase (validSecret) is Enter alone
        const typed = (secret === "" || ports.sendInput(paneId, secret, false, false, true)) && ports.sendInput(paneId, "\r", false, false, true);
        secret = "";
        return typed ? { ok: true } : { ok: false, code: "input_unavailable", message: "Check the terminal before trying again." };
      }
    }
    if (!conn.features.has("secret-input")) { secret = ""; return { ok: false, code: "unsupported", message: "Update this PC to use masked input." }; }
    const id = conn.nextSubmit++;
    conn.requests.set(id, { type: "secret", paneId });
    const result = new Promise<SubmitResult>((resolve) => {
      conn.submits.set(id, resolve);
      window.setTimeout(() => {
        if (conn.submits.delete(id)) { conn.requests.delete(id); resolve({ ok: false, code: "timeout", message: "Check the terminal before trying again." }); }
      }, 15_000);
    });
    try { ports.rawSend({ type: "secret", id, pane_id: paneId, prompt, secret }); }
    catch {
      conn.submits.get(id)?.(DISCONNECTED);
      conn.submits.delete(id);
      conn.requests.delete(id);
    } finally { secret = ""; }
    return result;
  });
}

export function matchesRequest(conn: SocketState, id: number, type: "submit" | "pending-action" | "secret" | "insert", paneId: string, pendingId?: string): boolean {
  const request = conn.requests.get(id);
  return request?.type === type && request.paneId === paneId && (type !== "pending-action" || request.pendingId === pendingId);
}

/** A send that did not go: its request (when it had one) and code in the connection trace, reported as an incident; never its pane or text. */
function traceRefusal(ports: SocketPorts, requestId: number | undefined, code: string): void {
  ports.trace.record("submit_result", { ...(requestId === undefined ? {} : { request_id: requestId }), result: "refused", error: code }, true);
}

export function resolveRequest(conn: SocketState, ports: SocketPorts, id: number, result: SubmitResult): void {
  const request = conn.requests.get(id);
  if (request && request.type !== "secret") {
    if (result.ok) ports.trace.record("submit_result", { request_id: id, result: "ok" });
    else traceRefusal(ports, id, result.code);
  }
  const settle = conn.submits.get(id);
  conn.submits.delete(id);
  conn.requests.delete(id);
  settle?.(result);
}

export function settleSubmits(conn: SocketState, result: SubmitResult): void {
  for (const settle of conn.submits.values()) settle(result);
  conn.submits.clear();
  conn.requests.clear();
}

/**
 * The connection ended with these requests unanswered. A chat draft sent at once (it has a command key) may have been
 * typed before its receipt was lost, so with `lookUp` it waits for a later connection to ask the bridge (askLost);
 * everything else, and everything when the page is leaving or the socket closing for good, settles as not confirmed.
 */
export function loseSubmits(conn: SocketState, ports: SocketPorts, lookUp: boolean): void {
  conn.lookups.clear();
  if (!lookUp) settleLost(conn, ports);
  for (const [id, settle] of conn.submits) {
    const request = conn.requests.get(id);
    const key = request?.commandKey;
    if (!lookUp || request === undefined || key === undefined) {
      if (request && request.type !== "secret") traceRefusal(ports, id, "disconnected");
      settle(DISCONNECTED);
      continue;
    }
    const timer = window.setTimeout(() => {
      const entry = conn.lost.get(key);
      if (entry?.timer !== timer) return;
      conn.lost.delete(key);
      ports.trace.record("submit_lookup", { request_id: id, result: "unknown", error: "lookup_timeout" }, true);
      settle(DISCONNECTED);
    }, LOOKUP_WAIT_MS);
    conn.lost.set(key, { paneId: request.paneId, requestId: id, settle, timer, askedOn: null });
  }
  conn.submits.clear();
  conn.requests.clear();
}

/** Every draft send still waiting for a lookup settles as not confirmed (the socket closed for good, or the page left). */
export function settleLost(conn: SocketState, ports?: SocketPorts): void {
  for (const entry of conn.lost.values()) {
    window.clearTimeout(entry.timer);
    ports?.trace.record("submit_result", { request_id: entry.requestId, result: "refused", error: "disconnected" }, true);
    entry.settle(DISCONNECTED);
  }
  conn.lost.clear();
  conn.lookups.clear();
}

/**
 * This connection's bridge said what it takes: ask it about each lost draft send not asked on this connection yet. A
 * bridge without `submit-status` cannot answer, so they settle as not confirmed, as before. Nothing is typed.
 */
export function askLost(conn: SocketState, ports: SocketPorts): void {
  if (conn.lost.size === 0 || !conn.featuresKnown || !ports.connected()) return;
  if (!conn.features.has("submit-status")) { settleLost(conn, ports); return; }
  for (const [key, entry] of conn.lost) {
    if (entry.askedOn === conn.connectionEpoch) continue;
    ask(conn, ports, key, entry);
  }
}

function ask(conn: SocketState, ports: SocketPorts, key: string, entry: { paneId: string; requestId: number; askedOn: number | null }): void {
  const id = conn.nextSubmit++;
  entry.askedOn = conn.connectionEpoch;
  conn.lookups.set(id, key);
  try {
    ports.rawSend({ type: "submit-status", id, pane_id: entry.paneId, command_key: key });
    ports.trace.record("submit_lookup", { request_id: entry.requestId });
  } catch {
    // the connection is ending: the next one asks again
    conn.lookups.delete(id);
    entry.askedOn = null;
  }
}

export function answerLookup(conn: SocketState, ports: SocketPorts, message: Extract<ServerMessage, { type: "submit-status-result" }>): void {
  const key = conn.lookups.get(message.id);
  const entry = key === undefined ? undefined : conn.lost.get(key);
  if (key === undefined || entry === undefined || entry.paneId !== message.pane_id) return;
  conn.lookups.delete(message.id);
  if (message.status === "pending") {
    ports.trace.record("submit_lookup", { request_id: entry.requestId, result: "pending" });
    const epoch = conn.connectionEpoch;
    window.setTimeout(() => {
      if (conn.lost.get(key) === entry && conn.connectionEpoch === epoch && ports.connected()) ask(conn, ports, key, entry);
    }, LOOKUP_RETRY_MS);
    return;
  }
  conn.lost.delete(key);
  window.clearTimeout(entry.timer);
  const result: SubmitResult = message.status === "accepted" ? { ok: true }
    : message.status === "refused" ? { ok: false, code: message.code ?? "submit_failed", message: message.message ?? "the pane did not take the message" }
    : DISCONNECTED;
  ports.trace.record("submit_lookup", { request_id: entry.requestId, result: result.ok ? "ok" : message.status === "refused" ? "refused" : "unknown",
    ...(result.ok ? {} : { error: result.code }) }, !result.ok);
  entry.settle(result);
}
