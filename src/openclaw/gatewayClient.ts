import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { logger } from "../logger.js";
import { buildDeviceAuthPayload } from "./deviceAuthPayload.js";
import { makeTextPreview } from "../common/utils/text.js";
import {
  type EventFrame,
  type HelloOk,
  chatEventSchema,
  connectChallengeEventSchema,
  frameSchema,
  helloOkSchema,
} from "./protocol.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "./deviceIdentity.js";

type Pending = {
  waitForFinal?: boolean;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
  method: string;
};

export type GatewayClientOptions = {
  url: string;
  token?: string;
  password?: string;
  instanceId?: string;
  role?: string;
  scopes?: string[];
  minProtocol?: number;
  maxProtocol?: number;
  requestTimeoutMs?: number;
  onEvent?: (evt: EventFrame) => void;
  onHelloOk?: (hello: HelloOk) => void;
  devLogEnabled?: boolean;
  devLogTextMaxLen?: number;
  devLogGatewayFrames?: boolean;
  connectReadyTimeoutMs?: number;
  websocketHandshakeTimeoutMs?: number;
  startupMaxAttempts?: number;
  startupRetryDelayMs?: number;
  tickTimeoutMultiplier?: number;
  onConnectionStateChange?: (state: {
    connected: boolean;
    reason?: string;
    observedAtMs: number;
  }) => void;
};

export type GatewayUsageCostParams = {
  days?: number;
  startDate?: string;
  endDate?: string;
};

export type GatewaySessionsUsageParams = {
  mode?: "utc" | "specific";
  utcOffset?: string;
  key?: string;
  limit?: number;
  startDate?: string;
  endDate?: string;
};

type GatewayRequestOptions = {
  waitForFinal?: boolean;
  timeoutMs?: number;
};

function summarizeRequestParams(method: string, params: unknown, textMaxLen: number): unknown {
  if (!params || typeof params !== "object") return null;
  const p = params as Record<string, unknown>;
  if (method === "chat.send") {
    const messageSummary = summarizeChatMessage(p.message, textMaxLen) as
      | {
          messageLen?: number | null;
          messagePreview?: string | null;
          textLen?: number | null;
          textPreview?: string | null;
          keys?: string[];
        }
      | undefined;
    return {
      sessionKey: typeof p.sessionKey === "string" ? p.sessionKey : null,
      messageSummary: messageSummary ?? null,
      idempotencyKey: typeof p.idempotencyKey === "string" ? p.idempotencyKey : null,
      timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : null,
    };
  }
  if (method === "chat.abort") {
    return {
      sessionKey: typeof p.sessionKey === "string" ? p.sessionKey : null,
      runId: typeof p.runId === "string" ? p.runId : null,
    };
  }
  if (method === "connect") {
    // Avoid logging full connect params; they contain signature/auth details.
    return { keys: Object.keys(p).slice(0, 20) };
  }
  return { keys: Object.keys(p).slice(0, 20) };
}

function summarizeChatMessage(message: unknown, textMaxLen: number): unknown {
  if (typeof message === "string") {
    return {
      type: "string",
      messageLen: message.length,
      messagePreview: makeTextPreview(message, textMaxLen),
    };
  }
  if (message && typeof message === "object") {
    const text = (message as { text?: unknown }).text;
    return {
      type: "object",
      keys: Object.keys(message as Record<string, unknown>).slice(0, 20),
      textLen: typeof text === "string" ? text.length : null,
      textPreview: typeof text === "string" ? makeTextPreview(text, textMaxLen) : null,
    };
  }
  return {
    type: typeof message,
    value: message ?? null,
  };
}

function summarizeResponsePayload(method: string, payload: unknown, textMaxLen: number): unknown {
  if (method === "chat.send" && payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    return {
      runId: typeof p.runId === "string" ? p.runId : null,
      accepted: p.accepted === true,
      keys: Object.keys(p).slice(0, 20),
    };
  }
  if (method === "connect" && payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    const policy = p.policy && typeof p.policy === "object" ? (p.policy as Record<string, unknown>) : null;
    return {
      protocol: typeof p.protocol === "number" ? p.protocol : null,
      tickIntervalMs: typeof policy?.tickIntervalMs === "number" ? policy.tickIntervalMs : null,
      keys: Object.keys(p).slice(0, 20),
    };
  }
  if (payload && typeof payload === "object") {
    return { keys: Object.keys(payload as Record<string, unknown>).slice(0, 20) };
  }
  if (typeof payload === "string") {
    return { textLen: payload.length, textPreview: makeTextPreview(payload, textMaxLen) };
  }
  return payload ?? null;
}

function summarizeEventPayload(evt: EventFrame, textMaxLen: number): unknown {
  if (evt.event === "chat") {
    const parsed = chatEventSchema.safeParse(evt.payload);
    if (!parsed.success) {
      return { parsed: false };
    }
    const chat = parsed.data;
    return {
      parsed: true,
      runId: chat.runId,
      state: chat.state,
      message: chat.message !== undefined ? summarizeChatMessage(chat.message, textMaxLen) : null,
      errorMessage:
        typeof chat.errorMessage === "string"
          ? {
              len: chat.errorMessage.length,
              preview: makeTextPreview(chat.errorMessage, textMaxLen),
            }
          : null,
    };
  }
  if (evt.payload && typeof evt.payload === "object") {
    return { keys: Object.keys(evt.payload as Record<string, unknown>).slice(0, 20) };
  }
  if (typeof evt.payload === "string") {
    return { textLen: evt.payload.length, textPreview: makeTextPreview(evt.payload, textMaxLen) };
  }
  return evt.payload ?? null;
}

export class GatewayClient {
  private ws: WebSocket | null = null;
  private opts: GatewayClientOptions;
  private pending = new Map<string, Pending>();
  private connectNonce: string | null = null;
  private connectSent = false;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private readyPromise: Promise<void> | null = null;
  private hello: HelloOk | null = null;

  private lastTickMs: number | null = null;
  private tickIntervalMs = 30_000;
  private tickTimeoutMultiplier = 10;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastTickWatchdogCheckMs: number | null = null;
  private connectReadyTimeout: NodeJS.Timeout | null = null;

  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 1000;
  private stopped = false;
  private startLoopPromise: Promise<void> | null = null;
  private hasConnectedOnce = false;
  private lastEmittedConnectionState: boolean | null = null;

  constructor(opts: GatewayClientOptions) {
    this.opts = opts;
    this.tickTimeoutMultiplier = Math.max(1, opts.tickTimeoutMultiplier ?? 10);
  }

  updateAuth(auth: { token?: string; password?: string }): void {
    this.opts.token = auth.token;
    this.opts.password = auth.password;
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (this.hello) return;
    if (this.startLoopPromise) {
      return this.startLoopPromise;
    }

    const startLoop = this.runStartLoop();
    this.startLoopPromise = startLoop;
    try {
      await startLoop;
    } finally {
      if (this.startLoopPromise === startLoop) {
        this.startLoopPromise = null;
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearTickWatchdog();
    this.hello = null;
    this.clearConnectReadyTimeout();
    this.ws?.close();
    this.ws = null;
    this.flushPending(new Error("gateway client stopped"));
    this.emitConnectionStateChange(false, "Gateway client stopped");
  }

  isReady(): boolean {
    return !!this.hello;
  }

  getHello(): HelloOk | null {
    return this.hello;
  }

  async getUsageStatus(): Promise<unknown> {
    return this.request("usage.status");
  }

  async getUsageCost(params?: GatewayUsageCostParams): Promise<unknown> {
    return this.request("usage.cost", params ?? {});
  }

  async getSessionsUsage(params: GatewaySessionsUsageParams, options?: GatewayRequestOptions): Promise<unknown> {
    return this.request("sessions.usage", params, options);
  }

  async getSessionsUsageLogs(params: { key: string; limit?: number }): Promise<unknown> {
    return this.request("sessions.usage.logs", params);
  }

  async getChatHistory(params: { sessionKey: string; limit?: number }): Promise<unknown> {
    return this.request("chat.history", params);
  }

  async request(method: string, params?: unknown, options?: GatewayRequestOptions): Promise<unknown> {
    await this.ensureReady();
    const id = randomUUID();
    const frame = { type: "req" as const, id, method, params };

    const text = JSON.stringify(frame);
    if (this.opts.devLogEnabled) {
      const textMaxLen = this.opts.devLogTextMaxLen ?? 200;
      logger.debug({ id, method, params: summarizeRequestParams(method, params, textMaxLen) }, "Gateway request send");
    }
    return new Promise<unknown>((resolve, reject) => {
      const timeoutMs = options?.timeoutMs ?? this.opts.requestTimeoutMs ?? 15_000;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Gateway request timed out: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timeout, method, waitForFinal: options?.waitForFinal });
      try {
        this.ws?.send(text);
      } catch (err) {
        const p = this.pending.get(id);
        if (p) clearTimeout(p.timeout);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureReady(): Promise<void> {
    if (this.hello) return;
    // Reconnect-safe: if the socket dropped after a prior successful connect,
    // the `readyPromise` might already be resolved but `hello` is null.
    for (;;) {
      if (this.hello) return;
      if (!this.readyPromise) {
        await this.start();
      }
      await this.readyPromise;
      if (this.hello) return;
      // If hello is still missing, reset and retry.
      this.readyPromise = null;
      this.readyResolve = null;
      this.readyReject = null;
    }
  }

  private async runStartLoop(): Promise<void> {
    const maxAttempts = Math.max(1, Math.trunc(this.opts.startupMaxAttempts ?? 90));
    const retryDelayMs = Math.max(0, Math.trunc(this.opts.startupRetryDelayMs ?? 1000));
    let lastError: Error = new Error("Gateway connect failed");

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.hello) return;
      try {
        await this.startOnce();
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (this.stopped || attempt >= maxAttempts) {
          break;
        }
        logger.warn(
          { attempt, maxAttempts, retryDelayMs, err: lastError.message },
          "Gateway connect attempt failed; retrying"
        );
        await sleep(retryDelayMs);
      }
    }

    // Initial startup failure tears down before the caller restarts the service.
    // Once connected, a bounded RPC/start attempt must not disable independent
    // background recovery during a longer Gateway update or restart.
    if (this.hasConnectedOnce) this.scheduleReconnect();
    else this.stop();
    throw lastError;
  }

  private async startOnce(): Promise<void> {
    if (this.hello) return;
    if (!this.readyPromise) {
      this.readyPromise = new Promise<void>((resolve, reject) => {
        this.readyResolve = resolve;
        this.readyReject = reject;
      });
    }
    this.open();
    return this.readyPromise;
  }

  private open(): void {
    if (this.stopped) return;
    if (this.ws) return;

    this.clearTickWatchdog();
    this.connectNonce = null;
    this.connectSent = false;
    this.hello = null;

    const url = this.opts.url;
    const handshakeTimeoutMs = Math.max(1, Math.trunc(this.opts.websocketHandshakeTimeoutMs ?? 4000));
    logger.info({ url }, "Connecting to OpenClaw gateway");
    const ws = new WebSocket(url, {
      maxPayload: 25 * 1024 * 1024,
      handshakeTimeout: handshakeTimeoutMs,
    });
    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.armConnectReadyTimeout();
      // Some gateways emit `connect.challenge` asynchronously; sending `connect`
      // too early (without a nonce) can be rejected for non-local connects.
      // Fallback: if no challenge arrives, send a nonce-less connect after a delay.
      // Ensure we send `connect` promptly; gateways may close sockets that don't
      // send a first frame quickly. If `connect.challenge` arrives first, it
      // will trigger `sendConnectIfNeeded()` with a nonce.
      setTimeout(() => this.sendConnectIfNeeded(), 50);
    });
    ws.on("message", (data) => {
      if (this.ws !== ws) return;
      this.handleMessage(rawDataToString(data));
    });
    ws.on("close", (code, reason) => {
      if (this.ws !== ws) return;
      this.clearConnectReadyTimeout();
      this.clearTickWatchdog();
      const reasonText = typeof reason === "string" ? reason : reason.toString("utf8");
      logger.warn({ code, reason: reasonText }, "Gateway websocket closed");
      this.ws = null;
      this.hello = null;
      this.emitConnectionStateChange(
        false,
        reasonText ? `Gateway websocket closed (${code}): ${reasonText}` : `Gateway websocket closed (${code})`
      );
      const closedErr = new Error(`gateway closed (${code}): ${reasonText}`);
      // If we weren't ready yet, reject the pending `start()` promise so callers
      // can retry instead of hanging forever.
      if (this.readyReject) {
        try {
          this.readyReject(closedErr);
        } catch {
          // ignore
        }
      }
      this.readyPromise = null;
      this.readyResolve = null;
      this.readyReject = null;
      this.flushPending(closedErr);
      if (this.hasConnectedOnce) {
        this.scheduleReconnect();
      }
    });
    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "Gateway websocket error");
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, Math.floor(this.backoffMs * 1.5));
    if (this.opts.devLogEnabled) {
      logger.debug({ delayMs: delay, nextBackoffMs: this.backoffMs }, "Gateway reconnect scheduled");
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private flushPending(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(err);
    }
    this.pending.clear();
  }

  private clearPendingConnectRequests(): void {
    for (const [id, pending] of this.pending.entries()) {
      if (pending.method !== "connect") continue;
      clearTimeout(pending.timeout);
      this.pending.delete(id);
    }
  }

  private handleMessage(text: string): void {
    const textMaxLen = this.opts.devLogTextMaxLen ?? 200;
    if (this.opts.devLogGatewayFrames) {
      logger.debug(
        { size: text.length, preview: makeTextPreview(text, textMaxLen) },
        "Gateway frame received"
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (err) {
      if (this.opts.devLogGatewayFrames) {
        logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            size: text.length,
            preview: makeTextPreview(text, textMaxLen),
          },
          "Gateway frame parse failed"
        );
      }
      return;
    }

    const frameResult = frameSchema.safeParse(parsed);
    if (!frameResult.success) {
      if (this.opts.devLogGatewayFrames) {
        logger.warn(
          {
            size: text.length,
            preview: makeTextPreview(text, textMaxLen),
          },
          "Gateway frame schema mismatch"
        );
      }
      return;
    }
    const frame = frameResult.data;

    if (frame.type === "event") {
      this.handleEvent(frame);
      return;
    }

    if (frame.type === "res") {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      if (pending.waitForFinal && frame.ok && (frame.payload as {status?:unknown} | null)?.status === "accepted") return;
      clearTimeout(pending.timeout);
      this.pending.delete(frame.id);
      if (frame.ok) {
        if (this.opts.devLogEnabled) {
          logger.debug(
            {
              id: frame.id,
              method: pending.method,
              ok: true,
              payload: summarizeResponsePayload(pending.method, frame.payload, textMaxLen),
            },
            "Gateway response ok"
          );
        }
        pending.resolve(frame.payload);
      } else {
        const code = frame.error?.code ?? "GATEWAY_ERROR";
        const msg = frame.error?.message ?? "Gateway request failed";
        if (this.opts.devLogEnabled) {
          logger.warn({ id: frame.id, method: pending.method, ok: false, code, message: msg }, "Gateway response error");
        }
        pending.reject(new Error(`${code}: ${msg}`));
      }
    }
  }

  private handleEvent(evt: EventFrame): void {
    if (evt.event === "tick") {
      this.lastTickMs = Date.now();
      if (this.opts.devLogGatewayFrames) {
        logger.debug({ event: "tick" }, "Gateway tick");
      }
      return;
    }
    if (evt.event === "connect.challenge") {
      const challenge = connectChallengeEventSchema.safeParse(evt.payload);
      if (challenge.success) {
        // Some gateways reject the optimistic first `connect` and then issue a
        // challenge. Allow a second `connect` carrying the nonce instead of
        // getting stuck behind the original in-flight attempt.
        if (this.connectSent && !this.hello) {
          this.clearPendingConnectRequests();
          this.connectSent = false;
        }
        this.connectNonce = challenge.data.nonce;
        if (this.opts.devLogEnabled) {
          logger.debug({ event: "connect.challenge", hasNonce: true }, "Gateway connect challenge received");
        }
        this.sendConnectIfNeeded();
      }
      return;
    }
    if (this.opts.devLogEnabled) {
      const textMaxLen = this.opts.devLogTextMaxLen ?? 200;
      logger.debug({ event: evt.event, payload: summarizeEventPayload(evt, textMaxLen) }, "Gateway event");
    }
    this.opts.onEvent?.(evt);
  }

  private clearTickWatchdog(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.lastTickMs = null;
    this.lastTickWatchdogCheckMs = null;
  }

  private startTickWatchdog(intervalMs: number): void {
    this.tickIntervalMs = intervalMs;
    if (this.tickTimer) clearInterval(this.tickTimer);
    const socket = this.ws;
    this.lastTickWatchdogCheckMs = Date.now();
    const watchdogPollIntervalMs = Math.max(250, Math.min(1000, Math.floor(intervalMs / 2)));
    const runtimePauseThresholdMs = Math.max(5000, Math.min(15_000, intervalMs));
    this.tickTimer = setInterval(() => {
      // Heartbeat history belongs only to the socket that completed hello.
      // A suspended/queued callback must never kill its replacement handshake.
      if (!socket || this.ws !== socket || !this.hello) return;
      if (this.lastTickMs === null) return;
      const nowMs = Date.now();
      const watchdogGapMs = this.lastTickWatchdogCheckMs == null ? 0 : nowMs - this.lastTickWatchdogCheckMs;
      this.lastTickWatchdogCheckMs = nowMs;
      if (watchdogGapMs > runtimePauseThresholdMs) {
        logger.warn(
          {
            watchdogGapMs,
            runtimePauseThresholdMs,
            tickIntervalMs: this.tickIntervalMs,
          },
          "Runtime pause detected, terminating stale gateway socket"
        );
        try {
          this.ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      const elapsed = nowMs - this.lastTickMs;
      const timeoutMs = this.tickIntervalMs * this.tickTimeoutMultiplier;
      if (elapsed > timeoutMs) {
        logger.warn(
          {
            elapsed,
            tickIntervalMs: this.tickIntervalMs,
            tickTimeoutMultiplier: this.tickTimeoutMultiplier,
            tickTimeoutMs: timeoutMs,
          },
          "Tick timeout, closing gateway socket"
        );
        try {
          this.ws.close(4000, "tick timeout");
        } catch {
          // ignore
        }
      }
    }, watchdogPollIntervalMs);
  }

  private armConnectReadyTimeout(): void {
    this.clearConnectReadyTimeout();
    const timeoutMs = Math.max(1, Math.trunc(this.opts.connectReadyTimeoutMs ?? 5000));
    this.connectReadyTimeout = setTimeout(() => {
      if (this.hello) return;
      this.onConnectError(new Error(`Gateway connect handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  }

  private clearConnectReadyTimeout(): void {
    if (this.connectReadyTimeout) {
      clearTimeout(this.connectReadyTimeout);
      this.connectReadyTimeout = null;
    }
  }

  private sendConnectIfNeeded(): void {
    if (this.connectSent) return;
    if (!this.ws) return;
    if (this.ws.readyState !== WebSocket.OPEN) return;

    this.connectSent = true;

    const identity = loadOrCreateDeviceIdentity(process.env);
    const role = this.opts.role ?? "operator";
    const scopes = this.opts.scopes ?? ["operator.admin"];
    const clientId = "gateway-client";
    const clientMode = "backend";
    const signedAtMs = Date.now();
    const authToken = this.opts.token ?? undefined;
    const auth =
      authToken || this.opts.password
        ? { token: authToken, password: this.opts.password }
        : undefined;

    const payload = buildDeviceAuthPayload({
      deviceId: identity.deviceId,
      clientId,
      clientMode,
      role,
      scopes,
      signedAtMs,
      token: authToken ?? null,
      nonce: this.connectNonce ?? undefined,
    });
    const signature = signDevicePayload(identity.privateKeyPem, payload);

    const connectParams = {
      minProtocol: this.opts.minProtocol ?? 3,
      maxProtocol: this.opts.maxProtocol ?? 4,
      client: {
        id: clientId,
        version: process.env.npm_package_version
          ? `golem-workers-relay/${process.env.npm_package_version}`
          : "golem-workers-relay/0.1.0",
        platform: process.platform,
        mode: clientMode,
        instanceId: this.opts.instanceId,
      },
      role,
      scopes,
      caps: [],
      auth,
      device: {
        id: identity.deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
        signature,
        signedAt: signedAtMs,
        nonce: this.connectNonce ?? undefined,
      },
    };

    const id = randomUUID();
    const frame = { type: "req" as const, id, method: "connect", params: connectParams };
    const timeoutMs = this.opts.requestTimeoutMs ?? 15_000;
    const timeout = setTimeout(() => {
      this.pending.delete(id);
      this.onConnectError(new Error("Gateway connect timed out"));
    }, timeoutMs);
    this.pending.set(id, {
      resolve: (value) => {
        clearTimeout(timeout);
        this.onConnectResponse(value);
      },
      reject: (err) => {
        clearTimeout(timeout);
        this.onConnectError(err);
      },
      timeout,
      method: "connect",
    });
    try {
      this.ws.send(JSON.stringify(frame));
    } catch (err) {
      clearTimeout(timeout);
      this.pending.delete(id);
      this.onConnectError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onConnectResponse(payload: unknown): void {
    this.clearConnectReadyTimeout();
    const parsed = helloOkSchema.safeParse(payload);
    if (!parsed.success) {
      this.onConnectError(new Error("Invalid hello-ok payload"));
      return;
    }

    this.hello = parsed.data;
    this.hasConnectedOnce = true;
    this.backoffMs = 1000;
    this.lastTickMs = Date.now();
    this.startTickWatchdog(this.hello.policy.tickIntervalMs);
    this.opts.onHelloOk?.(this.hello);

    logger.info(
      { protocol: this.hello.protocol, tickIntervalMs: this.hello.policy.tickIntervalMs },
      "Connected to OpenClaw gateway"
    );
    this.emitConnectionStateChange(true);

    this.readyResolve?.();
    this.readyResolve = null;
    this.readyReject = null;
  }

  private onConnectError(err: Error): void {
    this.clearConnectReadyTimeout();
    logger.warn({ err: err.message }, "Gateway connect failed");
    this.hello = null;
    this.emitConnectionStateChange(false, err.message);
    if (this.readyReject) {
      this.readyReject(err);
      this.readyResolve = null;
      this.readyReject = null;
      this.readyPromise = null;
    }
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.terminate();
    } catch {
      // ignore
    }
    // We detach the failed socket before terminating it, so its close handler
    // cannot schedule the next attempt.
    if (this.hasConnectedOnce) {
      this.scheduleReconnect();
    }
  }

  private emitConnectionStateChange(connected: boolean, reason?: string): void {
    if (this.lastEmittedConnectionState === connected) {
      return;
    }
    this.lastEmittedConnectionState = connected;
    this.opts.onConnectionStateChange?.({
      connected,
      reason,
      observedAtMs: Date.now(),
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rawDataToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data) && data.every((x) => Buffer.isBuffer(x))) {
    return Buffer.concat(data).toString("utf8");
  }
  try {
    return String(data);
  } catch {
    return "";
  }
}
