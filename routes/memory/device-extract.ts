/**
 * POST /api/device/memory/extract — memory for a browser with no identity.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * The situation this exists for: SOHAM's memory routes are owner-scoped, and an
 * owner is proven by a signed ID token. When there is no signed-in user — or
 * the token cannot be verified — the backend has no owner, so it reads no
 * memory and must write none. The assistant then greeted a returning visitor as
 * a stranger on every visit, which reads as the product forgetting them.
 *
 * The fix is *not* to invent an owner server-side. A server-issued anonymous id
 * is a row in a shared database that the next visitor can be handed by mistake,
 * and it turns "we could not verify you" into "we are silently accumulating a
 * profile of an unverified person". So the server does the only part it is good
 * at — extracting candidate memories from the turn — and hands them back
 * **without storing them**. The browser keeps them in IndexedDB, on that
 * device, under a device-scoped key. Nothing is written to Supabase, nothing is
 * shared between devices, and clearing site data erases it.
 *
 * Contract:
 *   request  { userMessage, assistantResponse | assistantMessage }
 *   response { success, scope:'device', stored:false, extracted, memories:[{content,category}] }
 *
 * Deliberately outside `/api/memory/…`: that prefix is a private namespace whose
 * middleware refuses unauthenticated callers, and that refusal is correct — it
 * protects owner-scoped data. This route reads no owner-scoped data at all, so
 * it must not borrow that gate (nor weaken it).
 *
 * What it will not do:
 *   • store anything, for anyone, ever (there is no storage call in this file);
 *   • scope anything to a `userId` — the handler ignores one entirely. A claim
 *     sent with no token is refused before this handler runs, by the same
 *     identity middleware that guards every other route: proving who you are is
 *     not something a body can do, and that rule is not relaxed here;
 *   • run when switched off (`SOHAM_DEVICE_MEMORY_DISABLED=1`).
 */

import type { Request, Response } from 'express';
import { getMemoryExtractionService } from '../../memory/memory-extraction-service';

/** Per-field ceiling. A turn is a message and a reply, not a document. */
const MAX_FIELD_CHARS = 8_000;

/** Ops kill-switch, mirroring `SOHAM_AGENT_DISABLED`. */
export function isDeviceMemoryDisabled(): boolean {
  return process.env.SOHAM_DEVICE_MEMORY_DISABLED === '1';
}

function readField(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_FIELD_CHARS);
}

export async function extractDeviceMemoriesHandler(req: Request, res: Response): Promise<void> {
  // The response is derived from a private conversation: never let a proxy or a
  // service worker keep a copy.
  res.setHeader('Cache-Control', 'no-store');

  try {
    if (isDeviceMemoryDisabled()) {
      res.json({ success: true, scope: 'device', stored: false, extracted: 0, memories: [], message: 'Device memory is disabled' });
      return;
    }

    const userMessage = readField(req.body?.userMessage);
    const assistantResponse = readField(req.body?.assistantResponse ?? req.body?.assistantMessage);
    if (!userMessage || !assistantResponse) {
      res.status(400).json({ error: 'Missing required fields: userMessage, assistantResponse (or assistantMessage)' });
      return;
    }

    const memoryService = getMemoryExtractionService();
    if (!memoryService.isEnabled()) {
      res.json({ success: true, scope: 'device', stored: false, extracted: 0, memories: [], message: 'Memory extraction is disabled' });
      return;
    }

    /*
     * Any `userId` that reached us is ignored, on purpose. Even a verified
     * caller gets no owner here: the memories belong to the device that asked,
     * and the response says so (`scope: 'device'`, `stored: false`). The only
     * rows this route could ever write are none.
     */
    const { memories } = await memoryService.extractOnly({ userMessage, assistantResponse });

    res.json({
      success: true,
      scope: 'device',
      stored: false,
      extracted: memories.length,
      memories,
      message: memories.length
        ? `Extracted ${memories.length} memories for this device. Nothing was stored on the server.`
        : 'No memories worth keeping on this device',
    });
  } catch (error) {
    // Extraction is a convenience: a failure must never cost the user the reply
    // they already have.
    res.json({
      success: true,
      scope: 'device',
      stored: false,
      extracted: 0,
      memories: [],
      message: 'Device memory extraction skipped due to an error',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
