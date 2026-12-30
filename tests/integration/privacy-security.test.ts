/**
 * Integration tests for privacy_security_get (read) plus the ONE live write
 * E2E in the whole suite: the draft lifecycle (draft_put → get state=draft →
 * draft_delete) is fully reversible and never touches the published version,
 * so it's safe to execute for real. `privacy_security_publish` (public impact)
 * remains statically verified only, never executed.
 */
import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { McpTestClient, hasLiveCreds } from "../helpers/mcp-test-client.js";
import { discoverFixtures, type Fixtures } from "../helpers/fixtures.js";

describe.skipIf(!hasLiveCreds())("Block F: Privacy & security (live API)", () => {
  let client: McpTestClient;
  let fx: Fixtures;
  beforeAll(async () => {
    client = await McpTestClient.start();
    fx = await discoverFixtures(client);
  });
  afterAll(async () => { await client.close(); });

  describe("privacy_security_get", () => {
    it("state=live (default) returns {commonCloud:{...procurement fields}}", async () => {
      const d = await client.callTool<{ commonCloud?: Record<string, unknown> }>("privacy_security_get", {
        productId: fx.primary.productId,
      });
      expect(d.commonCloud).toBeDefined();
      // known sub-keys from the live shape
      const keys = Object.keys(d.commonCloud!);
      expect(keys).toEqual(expect.arrayContaining(["dataAccessAndStorage", "privacy", "security"]));
    });

    it("explicit state=live matches the default", async () => {
      const def = await client.callTool<{ commonCloud?: unknown }>("privacy_security_get", { productId: fx.primary.productId });
      const live = await client.callTool<{ commonCloud?: unknown }>("privacy_security_get", { productId: fx.primary.productId, state: "live" });
      expect(JSON.stringify(live)).toBe(JSON.stringify(def));
    });

    it("state=draft returns 404/error when no draft exists (surfaced, not silent)", async () => {
      const err = await client.callToolExpectingError("privacy_security_get", {
        productId: fx.primary.productId, state: "draft",
      });
      expect(err).toMatch(/HTTP 404 /);
    });

    it("invalid state is rejected by our Zod enum", async () => {
      const err = await client.callToolExpectingError("privacy_security_get", {
        productId: fx.primary.productId, state: "bogus",
      });
      expect(err.toLowerCase()).toMatch(/invalid|enum|expected/);
    });

    it("schema exposes productId + state only", async () => {
      const tools = await client.listTools();
      const props = (tools.find((x) => x.name === "privacy_security_get")!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(Object.keys(props).sort()).toEqual(["productId", "state"]);
    });
  });

  // The ONE live write E2E of the suite. Fully reversible: creates a draft
  // whose content mirrors the live version (so the published info could not
  // change even in the worst case), verifies it exists, deletes it, and
  // verifies the no-draft state is restored. publish is NEVER called.
  describe("draft lifecycle (reversible write E2E)", () => {
    // True only while a draft created BY THIS TEST exists. The cleanup below
    // must never delete a draft a human has in progress in the vendor console.
    let ownDraft = false;

    afterAll(async () => {
      // Safety net: if an assertion failed mid-lifecycle, don't leave our own
      // stray draft behind — later runs assert that no draft exists.
      if (!ownDraft) return;
      try {
        await client.callTool("privacy_security_draft_delete", { productId: fx.primary.productId });
      } catch (e) {
        // 404 = the draft is already gone. Anything else means OUR draft may still
        // be in the vendor account — say so loudly and fail the run.
        if (!/HTTP 404 /.test(String(e))) {
          console.error(`[privacy-security] CLEANUP FAILED — a test draft may be left on ${fx.primary.productId}; delete it with privacy_security_draft_delete. Cause: ${String(e)}`);
          throw e;
        }
      }
    });

    it("draft_put → get(draft) → draft_delete round-trips and restores no-draft state", async (ctx) => {
      const productId = fx.primary.productId;

      // Guard: draft_put overwrites and draft_delete removes whatever draft is
      // there. If someone already has a draft in progress, skip — do not touch it.
      // (Best effort: the API has no conditional write, so a draft created in the
      // console in the instant between this check and the put is not protected.)
      let preExisting = true;
      try {
        await client.callTool("privacy_security_get", { productId, state: "draft" });
      } catch (e) {
        if (!/HTTP 404 /.test(String(e))) throw e; // only the API's own 404 ("no draft") is a green light
        preExisting = false;
      }
      if (preExisting) {
        console.warn(`[privacy-security] a draft already exists for ${productId} — skipping the write E2E to avoid clobbering it`);
        ctx.skip();
        return;
      }

      // Use the live payload as the draft body — a write with identical
      // content, so even an accidental publish would be a no-op.
      const live = await client.callTool<Record<string, unknown>>("privacy_security_get", { productId });
      expect(live.commonCloud).toBeDefined();

      ownDraft = true; // set before the write so cleanup runs even if put throws midway
      const put = await client.callTool<{ ok: boolean; productId: string }>(
        "privacy_security_draft_put",
        { productId, body: live }
      );
      expect(put.ok).toBe(true);

      const draft = await client.callTool<{ commonCloud?: Record<string, unknown> }>(
        "privacy_security_get",
        { productId, state: "draft" }
      );
      expect(draft.commonCloud).toBeDefined();

      // Regression guard: with a draft present the raw API's no-`state` default
      // flips to the draft. The tool pins `state=live`, so the default call must
      // still return the published record, byte-for-byte.
      const defDuringDraft = await client.callTool<Record<string, unknown>>("privacy_security_get", { productId });
      expect(JSON.stringify(defDuringDraft)).toBe(JSON.stringify(live));

      const del = await client.callTool<{ ok: boolean }>(
        "privacy_security_draft_delete",
        { productId }
      );
      expect(del.ok).toBe(true);
      ownDraft = false;

      // Back to the initial state: no draft → the API errors again.
      const err = await client.callToolExpectingError("privacy_security_get", {
        productId, state: "draft",
      });
      expect(err).toMatch(/HTTP 404 /); // the draft is really gone, not just "some error"
    });
  });
});
