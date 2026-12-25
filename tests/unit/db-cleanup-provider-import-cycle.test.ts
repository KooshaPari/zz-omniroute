/**
 * Regression coverage for cleanupProviderModelsAfterConnectionDelete:
 * post-delete provider-connection count and imported custom-model cleanup,
 * plus the absence of a models -> providers -> providers/deletion -> models
 * import cycle after the providerCounts.ts extraction.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cleanup-cycle-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const modelsSourcePath = path.join(repoRoot, "src/lib/db/models.ts");
const providerCountsPath = path.join(repoRoot, "src/lib/db/providerCounts.ts");

const core = await import("../../src/lib/db/core.ts");
const counts = await import("../../src/lib/db/providerCounts.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const models = await import("../../src/lib/db/models.ts");

const TEST_PROVIDER = "__test_cleanup_cycle_provider__";

function extractFunctionBody(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}`);
  assert.ok(start >= 0, `${name} must exist`);
  const nextExport = source.indexOf("\nexport ", start + 1);
  return nextExport >= 0 ? source.slice(start, nextExport) : source.slice(start);
}

async function resetStorage() {
  core.resetDbInstance();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      if (fs.existsSync(TEST_DATA_DIR)) {
        fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      break;
    } catch (error: unknown) {
      const code = (error as { code?: string } | undefined)?.code;
      if ((code === "EBUSY" || code === "EPERM") && attempt < 9) {
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      } else {
        throw error;
      }
    }
  }
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function seedImportedModels(providerId: string): Promise<void> {
  const db = core.getDbInstance();
  db.prepare(
    "INSERT INTO key_value (namespace, key, value) VALUES ('customModels', ?, ?)"
  ).run(
    providerId,
    JSON.stringify([
      { id: "imported-model", name: "Imported", source: "imported" },
      { id: "manual-model", name: "Manual", source: "manual" },
    ])
  );
}

function storedCustomModels(providerId: string): Array<{ id: string; source?: string }> {
  const db = core.getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
    .get(providerId) as { value?: string } | undefined;
  return row?.value ? (JSON.parse(row.value) as Array<{ id: string; source?: string }>) : [];
}

test("cleanup keeps imported models while a sibling connection remains", async () => {
  const first = await providersDb.createProviderConnection({
    provider: TEST_PROVIDER,
    authType: "apikey",
    name: "first",
    apiKey: "sk-cleanup-cycle-first",
  });
  const sibling = await providersDb.createProviderConnection({
    provider: TEST_PROVIDER,
    authType: "apikey",
    name: "sibling",
    apiKey: "sk-cleanup-cycle-sibling",
  });
  assert.ok(first?.id && sibling?.id);
  await seedImportedModels(TEST_PROVIDER);

  const result = await models.cleanupProviderModelsAfterConnectionDelete(TEST_PROVIDER, first.id);

  assert.equal(result.remainingConnections, 1);
  assert.equal(counts.getProviderConnectionsCount({ provider: TEST_PROVIDER }), 1);
  assert.deepEqual(result.removedImportedModelIds, []);
  assert.deepEqual(
    storedCustomModels(TEST_PROVIDER).map((model) => model.id),
    ["imported-model", "manual-model"]
  );
});

test("cleanup deletes imported models when deleting the last connection", async () => {
  const only = await providersDb.createProviderConnection({
    provider: TEST_PROVIDER,
    authType: "apikey",
    name: "only",
    apiKey: "sk-cleanup-cycle-only",
  });
  assert.ok(only?.id);
  await seedImportedModels(TEST_PROVIDER);

  const result = await models.cleanupProviderModelsAfterConnectionDelete(TEST_PROVIDER, only.id);

  assert.equal(result.remainingConnections, 0);
  assert.equal(counts.getProviderConnectionsCount({ provider: TEST_PROVIDER }), 0);
  assert.deepEqual(result.removedImportedModelIds, ["imported-model"]);
  assert.deepEqual(
    storedCustomModels(TEST_PROVIDER).map((model) => model.id),
    ["manual-model"]
  );
});

test("models cleanup has no direct import of ./providers or unused providerCounts import", () => {
  const source = fs.readFileSync(modelsSourcePath, "utf8");
  const body = extractFunctionBody(source, "cleanupProviderModelsAfterConnectionDelete");

  assert.doesNotMatch(body, /\bgetProviderConnectionsCount\s*\(/);
  assert.match(body, /SELECT count\(\*\) as cnt FROM provider_connections WHERE provider = @provider/);
  assert.doesNotMatch(source, /from\s+["']\.\/providerCounts["']/);
  assert.doesNotMatch(source, /from\s+["']\.\/providers["']/);
  assert.match(fs.readFileSync(providerCountsPath, "utf8"), /export function getProviderConnectionsCount/);
});
