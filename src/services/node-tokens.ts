import type { RuntimeEnv } from "../env";
import { encryptSecret } from "../domain/security";
import { readSetting } from "../domain/defaults";
import type { NodeRecord } from "../domain/types";
import type { DocumentStore } from "../storage/store";
import { probeNode, ThreeXuiClient } from "../adapters/xui/client";
import { listCollection } from "./xui-sync";

/**
 * Logs into the panel with the stored username/password and mints an admin-scope API token, then
 * verifies the token with a probe before saving it. A panel that rejects the token - or does not
 * expose the token endpoint - leaves the existing credentials untouched.
 */
export async function mintNodeApiToken(store: DocumentStore, env: RuntimeEnv, node: NodeRecord): Promise<{ ok: boolean; error?: string }> {
  if (!env.APP_ENCRYPTION_KEY) return { ok: false, error: "APP_ENCRYPTION_KEY is not configured." };
  const fail = async (message: string): Promise<{ ok: boolean; error?: string }> => {
    node.lastError = message;
    node.updatedAt = new Date().toISOString();
    await store.put("nodes", node.id, node);
    return { ok: false, error: message };
  };
  try {
    const client = await ThreeXuiClient.connect(env, node);
    const token = await client.createApiToken(`3xui-manager-${node.id.slice(0, 8)}`);
    const candidate: NodeRecord = { ...node, apiTokenEncrypted: await encryptSecret(token, env.APP_ENCRYPTION_KEY) };
    const probe = await probeNode(env, candidate);
    if (probe.status !== "online") return fail(probe.error ?? "The new API token could not be verified.");
    Object.assign(node, {
      apiTokenEncrypted: candidate.apiTokenEncrypted,
      status: probe.status, supportedApi: probe.clientApi, lastCheckedAt: probe.checkedAt,
      inboundCount: probe.inbounds, lastError: null, updatedAt: new Date().toISOString(),
    });
    await store.put("nodes", node.id, node);
    return { ok: true };
  } catch (error) {
    return fail(error instanceof Error ? error.message : "API token creation failed.");
  }
}

/**
 * Cron backfill: when enabled, mints tokens for a few enabled nodes per maintain tick and rotates
 * the queue, so provisioning never runs many panel logins in one invocation. Nodes that failed for
 * a non-transient reason are left alone for half an hour instead of being retried every tick.
 */
export async function runAutoProvisionApiTokens(
  store: DocumentStore,
  env: RuntimeEnv,
  runIndex: number,
  limit = 3,
): Promise<{ enabled: boolean; created: number; failed: number; remaining: number }> {
  if (!(await readSetting<boolean>(store, "autoProvisionApiTokens", false))) {
    return { enabled: false, created: 0, failed: 0, remaining: 0 };
  }
  const recentlyFailed = (node: NodeRecord): boolean => {
    const at = Date.parse(node.updatedAt);
    return Boolean(node.lastError) && Number.isFinite(at) && Date.now() - at < 30 * 60_000 && !/Too many subrequests/i.test(node.lastError!);
  };
  const nodes = (await listCollection<NodeRecord>(store, "nodes"))
    .filter((node) => node.enabled && !node.apiTokenEncrypted && !recentlyFailed(node))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (!nodes.length) return { enabled: true, created: 0, failed: 0, remaining: 0 };
  const start = Math.abs(runIndex) % nodes.length;
  const batch = [...nodes.slice(start), ...nodes.slice(0, start)].slice(0, limit);
  let created = 0;
  let failed = 0;
  for (const node of batch) {
    const result = await mintNodeApiToken(store, env, node);
    if (result.ok) created += 1;
    else {
      failed += 1;
      console.error(JSON.stringify({ event: "api_token_provision_failed", nodeId: node.id, message: result.error }));
    }
  }
  console.info(JSON.stringify({ event: "api_token_provision", created, failed, remaining: nodes.length - created }));
  return { enabled: true, created, failed, remaining: Math.max(0, nodes.length - created) };
}
