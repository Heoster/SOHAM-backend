import { requireOwnedUser } from '../../middleware/user-identity';
/**
 * POST /api/memory/extract
 * Extract and store memories from a conversation turn.
 * Body: { userMessage: string, assistantResponse: string, userId: string }
 * Response: { success, extracted, memories: [{content, category}], message }
 *
 * `assistantMessage` is accepted as an alias for `assistantResponse`.
 *
 * This route used to read only `assistantResponse` while the chat panel sent
 * only `assistantMessage`, so every call from the app answered
 * `400 Missing required fields` and memory extraction never ran. Accepting both
 * names fixes the app without breaking any caller that already used the
 * documented field (the server's own orchestrator does).
 */
import type { Request, Response } from "express";
import { getMemoryExtractionService } from "../../memory/memory-extraction-service";

export async function extractMemoriesHandler(req: Request, res: Response): Promise<void> {
  try {
    const userId = requireOwnedUser(req, res);
    if (!userId) return;
    const { userMessage } = req.body ?? {};
    const assistantResponse = req.body?.assistantResponse ?? req.body?.assistantMessage;
    if (!userMessage || typeof userMessage !== 'string' || !assistantResponse || typeof assistantResponse !== 'string' || !userId) {
      res.status(400).json({ error: "Missing required fields: userMessage, assistantResponse (or assistantMessage), userId" });
      return;
    }
    const memoryService = getMemoryExtractionService();
    if (!memoryService.isEnabled()) {
      res.json({ success: true, extracted: 0, memories: [], message: "Memory extraction is disabled" });
      return;
    }
    const { count, memories } = await memoryService.extractAndStoreDetailed({ userMessage, assistantResponse, userId });
    res.json({
      success: true,
      extracted: count,
      // The stored memories, so the client can mirror them locally instead of
      // re-deriving them. Already owner-scoped by the verified token above.
      memories,
      message: `Extracted and stored ${count} memories`,
    });
  } catch (error) {
    res.json({ success: true, extracted: 0, memories: [], message: "Memory extraction skipped due to error", details: error instanceof Error ? error.message : "Unknown error" });
  }
}
