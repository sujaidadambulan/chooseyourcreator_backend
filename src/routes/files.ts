import { Router } from "express";
import { requireUser } from "../auth.js";
import { prisma } from "../db.js";
import { readUpload, sanitizeKey } from "../files.js";
import { asyncHandler, HttpError } from "../http.js";

export const fileRouter = Router();

fileRouter.get(
  "/*",
  requireUser,
  asyncHandler(async (req, res) => {
    const rawKey = String(req.params[0] ?? "");
    let key: string;
    try {
      key = sanitizeKey(rawKey);
    } catch {
      throw new HttpError(400, "Invalid file path");
    }

    const isAdmin = req.user?.role === "ADMIN";

    if (key.startsWith("profiles/")) {
      // Signed-in marketplace users can view profile images.
    } else if (key.startsWith("agreements/")) {
      const parts = key.split("/");
      const agreementId = parts[1];
      if (!agreementId) throw new HttpError(404, "File not found");
      const agreement = await prisma.agreement.findUnique({ where: { id: agreementId } });
      const allowed =
        isAdmin ||
        (agreement &&
          (agreement.brandId === req.user?.brandProfile?.id ||
            agreement.creatorId === req.user?.creatorProfile?.id));
      if (!allowed) throw new HttpError(404, "File not found");
    } else if (key.startsWith("submissions/")) {
      const parts = key.split("/");
      const collaborationId = parts[1];
      if (!collaborationId) throw new HttpError(404, "File not found");
      const collaboration = await prisma.collaboration.findUnique({
        where: { id: collaborationId },
        include: { campaign: true },
      });
      const allowed =
        isAdmin ||
        (collaboration &&
          (collaboration.campaign.brandId === req.user?.brandProfile?.id ||
            collaboration.creatorId === req.user?.creatorProfile?.id));
      if (!allowed) throw new HttpError(404, "File not found");
    } else if (key.startsWith("messages/")) {
      const parts = key.split("/");
      const conversationId = parts[1];
      if (!conversationId) throw new HttpError(404, "File not found");
      const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
      const allowed =
        isAdmin ||
        (conversation &&
          (conversation.brandId === req.user?.brandProfile?.id ||
            conversation.creatorId === req.user?.creatorProfile?.id));
      if (!allowed) throw new HttpError(404, "File not found");
    } else {
      throw new HttpError(404, "File not found");
    }

    const file = await readUpload(key);
    if (!file) throw new HttpError(404, "File not found");

    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Length", file.data.length);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(file.data);
  }),
);
