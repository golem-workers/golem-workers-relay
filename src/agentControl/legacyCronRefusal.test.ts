import { expect, it, vi } from "vitest";
import { executeAgentControl } from "./executeAgentControl.js";
import type { AgentControlAction } from "./protocol.js";
const migrationId = "62ea724b-d167-408f-a41d-90a0dab4b063";
it.each([
  {kind:"codex.auth.clear",cronCapture:{migrationId,sourceProfile:"openai:a",destinationProfile:"openai:b"}},
  {kind:"codex.auth.sync",cronResume:migrationId},
  {kind:"codex.auth.pool.sync",cronTransition:{migrationId,sourceAccountId:"a",destinationAccountId:"b"}},
])("rejects legacy $kind before config, receipt or Gateway operations",async payload=>{
  const request = vi.fn();
  await expect(executeAgentControl({action:payload as AgentControlAction, gateway:{request},configPath:"/nonexistent-141/openclaw.json"})).rejects.toMatchObject({code:"CRON_TRANSITION_UNSUPPORTED"});
  expect(request).not.toHaveBeenCalled();
});
