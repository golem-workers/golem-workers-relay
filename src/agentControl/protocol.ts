import { z } from "zod";
const harnessSchema = z.enum(["openclaw", "codex"]);
const managedRuntimePolicySchema = z.union([
  z.object({ schemaVersion: z.literal(1), revision: z.number().int().positive(), chatHarness: harnessSchema }).strict(),
  z.object({ schemaVersion: z.literal(2), serverId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), globalRevision: z.number().int().positive(), revision: z.number().int().nonnegative(), harnessOverride: harnessSchema.nullable(), defaultHarness: harnessSchema, chatHarness: harnessSchema }).strict()
    .refine(policy => policy.chatHarness === (policy.harnessOverride ?? policy.defaultHarness), "Invalid effective harness"),
]);

const jsonRecordSchema: z.ZodType<Record<string, unknown>> = z.lazy(() =>
  z.record(z.string(), z.unknown())
);
const modelAssignmentPurposeSchema = z.enum([
  "main",
  "image",
  "imageGeneration",
  "videoGeneration",
  "musicGeneration",
  "pdf",
]);
export const thinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive", "persistent"]);
const thinkingDefaultSchema = thinkingLevelSchema
  .nullable()
  .optional();
const fastModeSchema = z.union([z.boolean(), z.literal("auto")]).nullable().optional();
const modelFallbacksSchema = z.array(z.string().min(1));
const modelRefStringSchema = z.string().min(1).nullable();
const codexAuthModeStatusSchema = z.object({
  available: z.boolean(),
  active: z.boolean(),
  message: z.string().min(1),
});
const codexAuthModesSchema = z.object({
  openaiLogin: codexAuthModeStatusSchema,
  apiKey: codexAuthModeStatusSchema,
});
export const codexAuthBundleSchema = z
  .object({
    formatVersion: z.literal(1),
    profileId: z.string().min(1),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    idToken: z.string().min(1),
    expiresAtMs: z.number().int().positive(),
    lastRefresh: z.string().min(1).nullable(),
    email: z.string().min(1).nullable(),
    accountId: z.string().min(1).nullable(),
    chatgptPlanType: z.string().min(1).nullable(),
  })
  .strict();
export type CodexAuthBundle = z.infer<typeof codexAuthBundleSchema>;
const subscriptionPoolMemberSchema = z.object({
  accountId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  credentialVersion: z.number().int().positive(),
  refreshedFromVersion: z.number().int().positive().optional(),
  refreshedFromAccessHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  enabled: z.boolean(),
  bundle: codexAuthBundleSchema,
}).strict();
const subscriptionPoolSummarySchema = z.object({
  revision: z.number().int().nonnegative(),
  phase: z.enum(["pending", "applied", "exiting", "exited"]).nullable(),
  members: z.array(z.object({ accountId: z.string(), profileId: z.string(), credentialVersion: z.number().int().positive(), enabled: z.boolean() })).max(32),
});
const selfNudgeSettingsSchema = z.object({
  enabled: z.boolean(),
  analyzedRecentMessageCount: z.number().int().min(0).max(50),
  baseTimeoutMs: z.number().int().min(1_000).max(2_147_483_647),
  model: z.string().min(1).nullable(),
  debugMessagesEnabled: z.boolean().optional(),
});

const ownerFenceSchema = z.object({ revision: z.string().regex(/^[0-9]+$/), active: z.array(z.string().regex(/^[1-9][0-9]{0,19}$/)), revoked: z.array(z.string().regex(/^[1-9][0-9]{0,19}$/)) });
export const agentControlActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("managedRuntime.preflight"),
    model: z.string().min(1).optional(),
    fallbacks: modelFallbacksSchema.optional(),
    purpose: modelAssignmentPurposeSchema.optional(),
    fallback: modelRefStringSchema.optional(),
    codexAuthMode: z.enum(["api_key", "openai_login"]).optional(),
  }),
  z.object({
    kind: z.literal("config.read"),
    includeRuntimeAuthContext: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("channels.status"),
  }),
  z.object({
    kind: z.literal("lifecycle.activeRuns"),
  }),
  z.object({
    kind: z.literal("config.apply"),
    configText: z.string().min(1),
    ownerFence: ownerFenceSchema.optional(),
    expectedRevision: z.string().optional(),
  }),
  z.object({
    kind: z.literal("config.validate"),
  }),
  z.object({
    kind: z.literal("gateway.restart"),
  }),
  z.object({
    kind: z.literal("relay.selfNudge.set"),
    settings: selfNudgeSettingsSchema,
  }),
  z.object({
    kind: z.literal("devicePairing.list"),
  }),
  z.object({
    kind: z.literal("devicePairing.approve"),
    requestId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("channelPairing.list"),
    channel: z.string().min(1),
    accountId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("channelPairing.approve"),
    channel: z.string().min(1),
    code: z.string().min(1),
    accountId: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("model.fence.read") }),
  z.object({ kind: z.literal("model.fence.reconcile"), revision: z.string().uuid(), predecessor: z.string().uuid().nullable(), model: z.string().min(1) }),
  z.object({
    kind: z.literal("model.set"),
    subscriptionBootstrap: z.literal(true).optional(),
    fence: z.object({ revision: z.string().uuid(), predecessor: z.string().uuid().nullable() }).optional(),
    model: z.string().min(1),
    fallbacks: modelFallbacksSchema,
    contextTokens: z.number().int().positive().nullable().optional(),
    thinkingDefault: thinkingDefaultSchema,
    fastMode: fastModeSchema,
  }),
  z.object({
    kind: z.literal("modelAssignments.read"),
  }),
  z.object({
    kind: z.literal("modelAssignment.set"),
    purpose: modelAssignmentPurposeSchema,
    primary: z.string().min(1),
    fallback: modelRefStringSchema,
    contextTokens: z.number().int().positive().nullable().optional(),
    thinkingDefault: thinkingDefaultSchema,
    fastMode: fastModeSchema,
  }),
  z.object({
    kind: z.literal("whatsapp.login.start"),
    forceRelink: z.boolean().optional(),
    timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  }),
  z.object({
    kind: z.literal("whatsapp.login.wait"),
    timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  }),
  z.object({
    kind: z.literal("codex.login.start"),
    forceRelink: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("codex.login.status"),
  }),
  z.object({
    kind: z.literal("codex.auth.set"),
    mode: z.enum(["openai_login", "api_key"]),
  }),
  z.object({
    kind: z.literal("codex.auth.export"),
  }),
  z.object({
    kind: z.literal("codex.auth.import"),
    bundle: codexAuthBundleSchema,
  }),
  z.object({ kind: z.literal("codex.auth.pool.sync"), cronTransition: z.object({ migrationId:z.string().uuid(),sourceAccountId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),destinationAccountId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict().optional(), revision: z.number().int().positive(), members: z.array(subscriptionPoolMemberSchema).max(32) }),
  z.object({ kind: z.literal("codex.auth.pool.status") }),
  z.object({ kind: z.literal("codex.auth.pool.exit"), revision: z.number().int().positive() }),
  z.object({
    kind: z.literal("codex.auth.sync"),
    cronResume: z.string().uuid().optional(),
    bundleVersion: z.number().int().positive(),
    bundle: codexAuthBundleSchema,
  }),
  z.object({
    kind: z.literal("model.verify"),
    model: z.string().min(1),
    verificationGrant: z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/).optional(),
  }),
  z.object({
    kind: z.literal("codex.auth.clear"),
    cronCapture: z.object({migrationId:z.string().uuid(),sourceProfile:z.string().min(1),destinationProfile:z.string().min(1)}).strict().optional(),
  }),
  z.object({
    kind: z.literal("github.auth.configure"),
    campaignId: z.string().min(1),
    authMethod: z.enum(["SSH_TOKEN", "GITHUB_OAUTH"]),
    githubAccount: z.string(),
    repositoryUrl: z.string(),
    accessToken: z.string().optional(),
    sshPrivateKey: z.string().optional(),
  }),
  z.object({
    kind: z.literal("github.oauth.status"),
    campaignId: z.string().min(1),
    repositoryUrl: z.string(),
  }),
  z.object({
    kind: z.literal("chat.statusNudge"),
    sessionKey: z.string().min(1),
    messageText: z.string().min(1),
    sourceBackendMessageId: z.string().min(1),
    timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  }),
  z.object({
    kind: z.literal("chat.abortTask"),
    backendMessageId: z.string().min(1),
    reason: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("cron.account.restore"), jobId: z.string().min(1).max(500),
    expectedRevision: z.string().regex(/^sha256:[A-Za-z0-9_-]{43}$/),
    disabledAtMs: z.number().int().positive(), createdAtMs: z.number().int().positive(),
    poolRevision: z.number().int().positive(), accountId: z.string().min(1).max(200),
    credentialVersion: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("cron.inventory.refresh"),
    requestId: z.string().min(1).max(200),
  }),
 ]).and(z.object({ runtimeInstallActionId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(), managedRuntimeExpectedConfigRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(), managedRuntimePolicy: managedRuntimePolicySchema.optional(), managedRuntimePolicyDigest: z.string().regex(/^[a-f0-9]{64}$/).optional() }));

export type AgentControlAction = z.infer<typeof agentControlActionSchema>;

export const agentControlResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("model.fence.read"), revision: z.string().nullable(), status: z.enum(["PENDING", "APPLIED", "UNRESOLVED", "CANCELLED"]).nullable(), model: z.string().nullable() }),
  z.object({ kind: z.literal("model.fence.reconcile"), revision: z.string(), status: z.enum(["UNRESOLVED", "CANCELLED"]), model: z.string() }),
  z.object({ kind: z.literal("managedRuntime.preflight"), compatible: z.literal(true), configRevision: z.string() }),
  z.object({
    kind: z.literal("config.read"),
    runtimeAuthContext: z.object({ version: z.literal(1), subscriptionAuth: z.boolean(), apiKeyAuth: z.boolean() }).optional(),
    configText: z.string().min(1),
    config: jsonRecordSchema,
    configRevision: z.string().optional(),
    ownerFenceVersion: z.literal(1).optional(),
    authorizationConfigVersion: z.literal(1).optional(),
    subscriptionPoolVersion: z.literal(1).optional(),
    cronAccountTransitionVersion: z.literal(1).optional(),
    subscriptionBootstrapVersion: z.literal(1).optional(),
    subscriptionBootstrapHarnessVersion: z.literal(1).optional(),
    subscriptionPoolExitVersion: z.literal(1).optional(),
    subscriptionPoolCompatibility: z.object({ compatible: z.boolean(), reason: z.string().optional() }).optional(),
    durableAuthorizationVersion: z.literal(1).optional(),
    durablePoolAuthorizationVersion: z.literal(1).optional(),
    durableAuthorizationResumeVersion: z.literal(1).optional(),
    durableAuthorizationReconcileVersion: z.literal(1).optional(),
    subscriptionConfigRuntimeState: z.enum(["applied", "pending", "unavailable"]).optional(),
    ownerRuntime: z.object({ version: z.literal(1), state: z.enum(["pending", "applied", "unavailable", "unsupported"]), enrolledFence: ownerFenceSchema.nullable(), configRevisionHash: z.string().nullable(), appliedConfigHash: z.string().nullable(), config: jsonRecordSchema.nullable() }).optional(),
  }),
  z.object({
    kind: z.literal("channels.status"),
    snapshot: jsonRecordSchema,
  }),
  z.object({
    kind: z.literal("lifecycle.activeRuns"),
    observedAt: z.string().datetime({ offset: true }),
    runtimeWorkload: z.object({
      probeVersion: z.literal(1),
      complete: z.literal(true),
      gatewayProcessFound: z.literal(true),
      busy: z.boolean(),
      reasons: z.array(
        z.object({
          kind: z.enum(["OPENCLAW_CHILD_PROCESS", "CODEX_PROCESS"]),
          processId: z.number().int().positive(),
          parentProcessId: z.number().int().nonnegative(),
          executable: z.string().min(1).max(80),
        }),
      ),
    }),
    runs: z.array(
      z.object({
        provider: z.string().min(1),
        agentId: z.string().min(1).optional(),
        sessionId: z.string().min(1),
        runId: z.string().min(1),
        status: z.enum(["RUNNING", "WAITING"]),
      }),
    ),
  }),
  z.object({
    kind: z.literal("config.apply"),
    applied: z.literal(true),
    committedRevision: z.string().optional(),
    committedConfigText: z.string().optional(),
  }),
  z.object({
    kind: z.literal("config.validate"),
    valid: z.literal(true),
  }),
  z.object({
    kind: z.literal("gateway.restart"),
    restarted: z.literal(true),
    activeState: z.string().min(1),
    subState: z.string().min(1),
    result: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("relay.selfNudge.set"),
    applied: z.literal(true),
    restartScheduled: z.literal(true),
  }),
  z.object({
    kind: z.literal("devicePairing.list"),
    pending: z.array(z.unknown()),
    paired: z.array(z.unknown()),
  }),
  z.object({
    kind: z.literal("devicePairing.approve"),
    approved: z.literal(true),
    payload: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal("channelPairing.list"),
    requests: z.array(z.unknown()),
  }),
  z.object({
    kind: z.literal("channelPairing.approve"),
    approved: z.literal(true),
    payload: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal("model.set"),
    subscriptionBootstrap: z.literal(true).optional(),
    applied: z.literal(true),
    restarted: z.literal(true),
    model: z.string().min(1),
    fallbacks: modelFallbacksSchema,
    contextTokens: z.number().int().positive().nullable(),
    thinkingDefault: thinkingDefaultSchema,
    fastMode: fastModeSchema,
    activeState: z.string().min(1),
    subState: z.string().min(1),
    result: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("modelAssignments.read"),
    assignments: z.array(
      z.object({
        purpose: modelAssignmentPurposeSchema,
        primary: modelRefStringSchema,
        fallback: modelRefStringSchema,
        thinkingDefault: thinkingDefaultSchema,
        fastMode: fastModeSchema,
      })
    ),
  }),
  z.object({
    kind: z.literal("modelAssignment.set"),
    applied: z.literal(true),
    restarted: z.literal(true),
    purpose: modelAssignmentPurposeSchema,
    primary: z.string().min(1),
    fallback: modelRefStringSchema,
    contextTokens: z.number().int().positive().nullable(),
    thinkingDefault: thinkingDefaultSchema,
    fastMode: fastModeSchema,
    activeState: z.string().min(1),
    subState: z.string().min(1),
    result: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("whatsapp.login.start"),
    qrDataUrl: z.string().min(1).nullable(),
    message: z.string().min(1),
  }),
  z.object({
    kind: z.literal("whatsapp.login.wait"),
    connected: z.boolean(),
    message: z.string().min(1),
  }),
  z.object({
    kind: z.literal("codex.login.start"),
    state: z.enum(["not_logged_in", "pending", "connected", "failed", "unavailable"]),
    message: z.string().min(1),
    verificationUrl: z.string().min(1).nullable(),
    userCode: z.string().min(1).nullable(),
    expiresAtMs: z.number().int().positive().nullable(),
    pollAfterMs: z.number().int().min(0).nullable(),
    profileId: z.string().min(1).nullable(),
    email: z.string().min(1).nullable(),
    accountId: z.string().min(1).nullable(),
    lastError: z.string().min(1).nullable(),
    authModes: codexAuthModesSchema.optional(),
  }),
  z.object({
    kind: z.literal("codex.login.status"),
    state: z.enum(["not_logged_in", "pending", "connected", "failed", "unavailable"]),
    message: z.string().min(1),
    verificationUrl: z.string().min(1).nullable(),
    userCode: z.string().min(1).nullable(),
    expiresAtMs: z.number().int().positive().nullable(),
    pollAfterMs: z.number().int().min(0).nullable(),
    profileId: z.string().min(1).nullable(),
    email: z.string().min(1).nullable(),
    accountId: z.string().min(1).nullable(),
    lastError: z.string().min(1).nullable(),
    authModes: codexAuthModesSchema.optional(),
  }),
  z.object({
    kind: z.literal("codex.auth.set"),
    mode: z.enum(["openai_login", "api_key"]),
    applied: z.literal(true),
    authModes: codexAuthModesSchema.optional(),
  }),
  z.object({
    kind: z.literal("codex.auth.export"),
    bundle: codexAuthBundleSchema,
  }),
  z.object({
    kind: z.literal("codex.auth.import"),
    applied: z.literal(true),
    profileId: z.string().min(1),
    email: z.string().min(1).nullable(),
    accountId: z.string().min(1).nullable(),
    expiresAtMs: z.number().int().positive(),
    authModes: codexAuthModesSchema,
  }),
  subscriptionPoolSummarySchema.extend({ kind: z.literal("codex.auth.pool.sync") }),
  subscriptionPoolSummarySchema.extend({ kind: z.literal("codex.auth.pool.status") }),
  subscriptionPoolSummarySchema.extend({ kind: z.literal("codex.auth.pool.exit") }),
  z.object({
    kind: z.literal("codex.auth.sync"),
    applied: z.boolean(),
    reason: z.enum(["applied", "up_to_date"]),
    bundleVersion: z.number().int().positive(),
    profileId: z.string().min(1),
    email: z.string().min(1).nullable(),
    accountId: z.string().min(1).nullable(),
    expiresAtMs: z.number().int().positive(),
    authModes: codexAuthModesSchema,
  }),
  z.object({
    kind: z.literal("model.verify"),
    model: z.string().min(1),
    verified: z.literal(true),
  }),
  z.object({
    kind: z.literal("codex.auth.clear"),
    applied: z.literal(true),
  }),
  z.object({
    kind: z.literal("github.auth.configure"),
    configured: z.boolean(),
    authMethod: z.enum(["SSH_TOKEN", "GITHUB_OAUTH"]),
    credentialState: z.enum(["configured", "pending", "failed"]),
    message: z.string().min(1),
    repositoryReachable: z.boolean().nullable(),
    configPath: z.string().min(1),
    verificationUrl: z.string().min(1).nullable(),
    userCode: z.string().min(1).nullable(),
    pollAfterMs: z.number().int().min(0).nullable(),
    deployPublicKey: z.string().min(1).nullable(),
  }),
  z.object({
    kind: z.literal("github.oauth.status"),
    credentialState: z.enum(["configured", "pending", "failed"]),
    message: z.string().min(1),
    repositoryReachable: z.boolean().nullable(),
    configPath: z.string().min(1),
    verificationUrl: z.string().min(1).nullable(),
    userCode: z.string().min(1).nullable(),
    pollAfterMs: z.number().int().min(0).nullable(),
  }),
  z.object({
    kind: z.literal("chat.statusNudge"),
    accepted: z.literal(true),
    runId: z.string().min(1).nullable(),
  }),
  z.object({
    kind: z.literal("chat.abortTask"),
    aborted: z.boolean(),
  }),
  z.object({
    kind: z.literal("cron.account.restore"), status: z.enum(["restored","unchanged"]),
  }),
  z.object({
    kind: z.literal("cron.inventory.refresh"),
    acceptedHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    observedAt: z.string().datetime({ offset: true }),
    collectionStatus: z.enum(["COMPLETE", "PARTIAL", "FAILED"]),
  }),
]).and(z.object({ managedRuntimePolicyVersion: z.literal(2).optional(), managedRuntimePolicy: managedRuntimePolicySchema.optional(), managedRuntimePolicyDigest: z.string().regex(/^[a-f0-9]{64}$/).optional() }));

export type AgentControlResult = z.infer<typeof agentControlResultSchema>;

export const agentControlRequestSchema = z.object({
  type: z.literal("request"),
  requestType: z.literal("agent.control"),
  requestId: z.string().min(1),
  action: agentControlActionSchema,
});

export const agentControlAcceptedResponseSchema = z.object({
  accepted: z.literal(true),
  result: agentControlResultSchema,
});
