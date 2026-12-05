import type { RuntimeEnv } from "../env";
import { randomToken, encryptSecret } from "../domain/security";
import { servesPlan } from "../domain/defaults";
import type { ClientMapping, Inbound, InboundNodeBinding, NodeRecord, User } from "../domain/types";
import type { DocumentStore, Page } from "../storage/store";
import { ThreeXuiClient, clientQuota, quotaMatches, readPanelClients, type XuiInbound } from "../adapters/xui/client";
import { syncWireGuardPeer } from "./wireguard";

async function listAll<T>(store: DocumentStore, collection: string, prefix?: string): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<T> = await store.list<T>(collection, { limit: 100, cursor, prefix });
    rows.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return rows;
}

export interface SyncResult {
  status: "synced" | "partial" | "failed";
  success: number;
  failed: number;
  errors: Array<{ nodeId: string; message: string }>;
}

const ERROR_REFRESH_MS = 30 * 60 * 1000;

/**
 * Whether a sync attempt must be persisted. Availability changes (enable, synced nodes, WireGuard
 * keys) always win and recovery from a degraded state is immediate; churn between degraded labels
 * or error texts is refreshed at most every 30 minutes, so a panel that keeps failing cannot rewrite
 * the same mapping on every tick.
 */
export function shouldPersistMapping(previousDocument: string, mapping: ClientMapping, nowMs = Date.now()): boolean {
  if (JSON.stringify(mapping) === previousDocument) return false;
  let previous: ClientMapping;
  try {
    previous = JSON.parse(previousDocument) as ClientMapping;
  } catch {
    return true;
  }
  const availabilityChanged = previous.enable !== mapping.enable
    || JSON.stringify(previous.syncedNodes ?? []) !== JSON.stringify(mapping.syncedNodes ?? [])
    || JSON.stringify(previous.nodeEncryption ?? null) !== JSON.stringify(mapping.nodeEncryption ?? null)
    || (previous.wgPublicKey ?? null) !== (mapping.wgPublicKey ?? null)
    || (previous.wgPrivateKey ?? null) !== (mapping.wgPrivateKey ?? null)
    || JSON.stringify(previous.wgAddresses ?? null) !== JSON.stringify(mapping.wgAddresses ?? null);
  if (availabilityChanged) return true;
  const savedAt = Date.parse(previous.updatedAt);
  if (!Number.isFinite(savedAt) || nowMs - savedAt >= ERROR_REFRESH_MS) return true;
  return previous.syncStatus === "synced" || mapping.syncStatus === "synced";
}

interface InboundSyncTask {
  inbound: Inbound;
  mapping: ClientMapping;
  eligible: boolean;
  storedMapping: string;
  bindingsByNode: Map<string, InboundNodeBinding>;
  nodes: string[];
  previousNodes: Set<string>;
  nodeResults: Set<string>;
  inboundSuccess: number;
  inboundFailed: number;
  deferred: number;
  inboundErrors: SyncResult["errors"];
}

/** A scheduler resource limit, not a panel state change, so it must not flip a mapping's status. */
const DEFERRED_MESSAGE = /Too many subrequests/i;

/**
 * Brings one account in line with its plan. Inbounds are grouped by node so the panel is logged into
 * and listed once per node instead of once per inbound: a 28-inbound account used to exceed the
 * Workers subrequest limit on every pass, which then rewrote the same failure state on each tick.
 */
export async function syncUserEntitlements(store: DocumentStore, env: RuntimeEnv, userId: string): Promise<SyncResult> {
  const user = await store.get<User>("users", userId);
  if (!user) throw new Error("User not found.");
  const [inbounds, mappings, allBindings] = await Promise.all([
    listAll<Inbound>(store, "inbounds"),
    listAll<ClientMapping>(store, "clients", `${userId}:`),
    listAll<InboundNodeBinding>(store, "inbound-node-bindings"),
  ]);
  const enabledInboundIds = new Set(inbounds.filter((inbound) => servesPlan(inbound, user)).map((inbound) => inbound.id));
  const byInbound = new Map(mappings.map((mapping) => [mapping.inboundId, mapping]));
  const now = new Date().toISOString();
  const hasTraffic = user.planTrafficBytes > user.billedBytes;
  const unexpired = !user.planExpiresAt || Date.parse(user.planExpiresAt) > Date.now();
  let success = 0;
  let failed = 0;
  let deferred = 0;
  const errors: SyncResult["errors"] = [];

  const tasks: InboundSyncTask[] = [];
  for (const inbound of inbounds) {
    const eligible = enabledInboundIds.has(inbound.id) && user.enabled && unexpired && hasTraffic;
    let mapping = byInbound.get(inbound.id);
    if (!mapping && enabledInboundIds.has(inbound.id) && hasTraffic) {
      const encryptedSecret = inbound.protocol.toLowerCase() === "trojan" && env.APP_ENCRYPTION_KEY
        ? await encryptSecret(randomToken(24), env.APP_ENCRYPTION_KEY)
        : null;
      mapping = {
        id: `${user.id}:${inbound.id}`,
        userId: user.id,
        inboundId: inbound.id,
        email: `u_${user.id}_${inbound.id}`,
        clientId: crypto.randomUUID(),
        encryptedSecret,
        flow: inbound.protocol.toLowerCase() === "vless" ? inbound.defaultFlow ?? "" : "",
        enable: eligible,
        syncStatus: "pending",
        syncError: null,
        syncedNodes: [],
        createdAt: now,
        updatedAt: now,
      };
      await store.put("clients", mapping.id, mapping);
    }
    if (!mapping) continue;
    const storedMapping = JSON.stringify(mapping);
    mapping.enable = eligible;
    const bindings = allBindings.filter((binding) => binding.inboundId === inbound.id);
    const previousNodes = new Set(mapping.syncedNodes ?? []);
    tasks.push({
      inbound, mapping, eligible, storedMapping, previousNodes,
      bindingsByNode: new Map(bindings.map((binding) => [binding.nodeId, binding])),
      nodes: eligible ? [...new Set(bindings.map((binding) => binding.nodeId))] : [...previousNodes],
      nodeResults: new Set(),
      inboundSuccess: 0,
      inboundFailed: 0,
      deferred: 0,
      inboundErrors: [],
    });
  }

  const recordFailure = (task: InboundSyncTask, nodeId: string, message: string): void => {
    if (DEFERRED_MESSAGE.test(message)) {
      // The invocation ran out of subrequests before this node could be checked. Keep the mapping's
      // last known state; retrying with the same result must not look like a panel failure.
      deferred += 1;
      task.deferred += 1;
      if (task.previousNodes.has(nodeId)) task.nodeResults.add(nodeId);
      console.error(JSON.stringify({ event: "sync_deferred", nodeId, message }));
      return;
    }
    task.inboundFailed += 1;
    task.inboundErrors.push({ nodeId, message });
    failed += 1;
    errors.push({ nodeId, message });
    if (task.previousNodes.has(nodeId)) task.nodeResults.add(nodeId);
  };

  const visits = new Map<string, InboundSyncTask[]>();
  for (const task of tasks) {
    for (const nodeId of task.nodes) {
      const list = visits.get(nodeId) ?? [];
      list.push(task);
      visits.set(nodeId, list);
    }
  }
  for (const [nodeId, nodeTasks] of visits) {
    const node = await store.get<NodeRecord>("nodes", nodeId);
    if (!node || !node.enabled) {
      const message = node ? "Node is disabled; synchronization is deferred." : "Node record is missing.";
      for (const task of nodeTasks) recordFailure(task, nodeId, message);
      continue;
    }
    let client: ThreeXuiClient;
    let panelInbounds: XuiInbound[];
    try {
      client = await ThreeXuiClient.connect(env, node);
      panelInbounds = await client.listInbounds();
    } catch (error) {
      const message = error instanceof Error ? error.message : "3X-UI synchronization failed.";
      for (const task of nodeTasks) recordFailure(task, nodeId, message);
      continue;
    }
    const usageByInbound = new Map<number, Map<string, number> | null>();
    const usageFor = (panelInboundId: number): Map<string, number> | null => {
      if (!usageByInbound.has(panelInboundId)) {
        try {
          usageByInbound.set(panelInboundId, client.readClientUsage(panelInbounds, panelInboundId));
        } catch {
          usageByInbound.set(panelInboundId, null);
        }
      }
      return usageByInbound.get(panelInboundId) ?? null;
    };
    const panelClientsByInbound = new Map<number, Map<string, Record<string, unknown>> | null>();
    const panelClientsFor = (panelInboundId: number): Map<string, Record<string, unknown>> | null => {
      if (!panelClientsByInbound.has(panelInboundId)) panelClientsByInbound.set(panelInboundId, readPanelClients(panelInbounds, panelInboundId));
      return panelClientsByInbound.get(panelInboundId) ?? null;
    };
    for (const task of nodeTasks) {
      const binding = task.bindingsByNode.get(nodeId);
      try {
        if (task.inbound.protocol.toLowerCase() === "wireguard") {
          // WireGuard has no per-client records: the account owns one peer with its own key pair.
          if (binding) await syncWireGuardPeer(store, client, task.mapping, task.inbound, nodeId, binding.panelInboundId, task.eligible);
        } else if (!task.eligible) {
          const existing = binding ? panelClientsFor(binding.panelInboundId)?.get(task.mapping.email) : undefined;
          if (existing?.enable !== false) await client.disableClient(task.mapping);
        } else if (binding) {
          const used = usageFor(binding.panelInboundId)?.get(task.mapping.email);
          const existing = panelClientsFor(binding.panelInboundId)?.get(task.mapping.email);
          // Only call the panel when the row actually drifted; a retry that finds the client already
          // in step must not spend a subrequest (or another tick's repair) on the same write.
          if (!existing || !quotaMatches(existing, clientQuota(task.mapping, task.inbound, user, used))) {
            await client.upsertClient(task.mapping, task.inbound, binding, user, used);
          }
        }
        task.nodeResults.add(nodeId);
        task.inboundSuccess += 1;
        success += 1;
      } catch (error) {
        recordFailure(task, nodeId, error instanceof Error ? error.message : "3X-UI synchronization failed.");
      }
    }
  }

  for (const task of tasks) {
    const { mapping } = task;
    const expected = task.eligible ? task.bindingsByNode.size : task.previousNodes.size;
    mapping.syncedNodes = [...task.nodeResults];
    // A run that only ran out of subrequests leaves the last verified state untouched.
    if (task.deferred === 0 || task.inboundFailed > 0) {
      mapping.syncStatus = expected === 0 ? "pending" : task.inboundFailed === 0 ? "synced" : task.inboundSuccess > 0 ? "partial" : "failed";
      mapping.syncError = task.inboundErrors.map((item) => `${item.nodeId}: ${item.message}`).join("; ").slice(0, 500) || null;
    }
    // Repairs and quota retries call this every tick; only changed state (or a stale error text) is
    // worth a row write, since each app_records upsert costs a table row plus its index row.
    if (!shouldPersistMapping(task.storedMapping, mapping)) continue;
    mapping.updatedAt = now;
    await store.put("clients", mapping.id, mapping);
  }
  return { status: failed === 0 ? (deferred > 0 ? "partial" : "synced") : success > 0 ? "partial" : "failed", success, failed, errors };
}

export async function syncClientToNodes(store: DocumentStore, env: RuntimeEnv, mapping: ClientMapping): Promise<SyncResult> {
  const inbound = await store.get<Inbound>("inbounds", mapping.inboundId);
  const user = await store.get<User>("users", mapping.userId);
  if (!inbound || !user) throw new Error("Client mapping has no matching user or inbound.");
  const bindings = await listAll<InboundNodeBinding>(store, "inbound-node-bindings", `${inbound.id}:`);
  const storedMapping = JSON.stringify(mapping);
  let success = 0;
  let failed = 0;
  const errors: SyncResult["errors"] = [];
  const syncedNodes: string[] = [];
  const previouslySyncedNodes = new Set(mapping.syncedNodes ?? []);
  const hasTraffic = user.planTrafficBytes > user.billedBytes && (!user.planExpiresAt || Date.parse(user.planExpiresAt) > Date.now());
  for (const binding of bindings) {
    const node = await store.get<NodeRecord>("nodes", binding.nodeId);
    if (!node?.enabled) {
      failed += 1;
      errors.push({ nodeId: binding.nodeId, message: node ? "Node is disabled; synchronization is deferred." : "Node record is missing." });
      if (previouslySyncedNodes.has(binding.nodeId)) syncedNodes.push(binding.nodeId);
      continue;
    }
    try {
      const client = await ThreeXuiClient.connect(env, node);
      if (inbound.protocol.toLowerCase() === "wireguard") {
        await syncWireGuardPeer(store, client, mapping, inbound, binding.nodeId, binding.panelInboundId, mapping.enable && user.enabled && hasTraffic);
      } else {
        const panelInbounds = await client.listInbounds();
        let used: number | undefined;
        try {
          used = client.readClientUsage(panelInbounds, binding.panelInboundId).get(mapping.email);
        } catch {
          used = undefined;
        }
        const existing = readPanelClients(panelInbounds, binding.panelInboundId)?.get(mapping.email);
        if (!mapping.enable || !user.enabled || !hasTraffic) {
          if (existing?.enable !== false) await client.disableClient(mapping);
        } else if (!existing || !quotaMatches(existing, clientQuota(mapping, inbound, user, used))) {
          await client.upsertClient(mapping, inbound, binding, user, used);
        }
      }
      syncedNodes.push(node.id);
      success += 1;
    } catch (error) {
      failed += 1;
      errors.push({ nodeId: binding.nodeId, message: error instanceof Error ? error.message : "Synchronization failed." });
      if (previouslySyncedNodes.has(binding.nodeId)) syncedNodes.push(binding.nodeId);
    }
  }
  mapping.syncedNodes = syncedNodes;
  mapping.syncStatus = failed === 0 && bindings.length > 0 ? "synced" : success > 0 ? "partial" : "failed";
  mapping.syncError = errors.map((item) => `${item.nodeId}: ${item.message}`).join("; ").slice(0, 500) || null;
  if (!shouldPersistMapping(storedMapping, mapping)) return { status: mapping.syncStatus, success, failed, errors };
  mapping.updatedAt = new Date().toISOString();
  await store.put("clients", mapping.id, mapping);
  return { status: mapping.syncStatus, success, failed, errors };
}

export async function listCollection<T>(store: DocumentStore, collection: string, prefix?: string): Promise<T[]> {
  return listAll<T>(store, collection, prefix);
}
