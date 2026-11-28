import { Router } from "express";
import { performance } from "node:perf_hooks";
import multer from "multer";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { prisma } from "../db.js";
import { deleteUpload, detectFileSignature, writeUpload } from "../files.js";
import { asyncHandler, HttpError } from "../http.js";
import { createNotification } from "../notifications.js";

import { ensureConversation } from "../workflow.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const MESSAGE_MEDIA_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);

export const messageRouter = Router();
messageRouter.use(requireUser);

function canAccess(user: Express.Request["user"], conversation: { brandId: string; creatorId: string }) {
  return user?.brandProfile?.id === conversation.brandId || user?.creatorProfile?.id === conversation.creatorId;
}

// Statuses where a creator is allowed to message
// Creators can message only after the brand accepts them
const CREATOR_ALLOWED_COLLAB_STATUSES = new Set([
  "ACCEPTED",
  "AGREEMENT_PENDING",
  "PAYMENT_PENDING",
  "ACTIVE",
  "CONTENT_SUBMITTED",
  "PAYMENT_REQUESTED",
  "COMPLETED",
]);

async function assertCreatorMessagingPermission(
  user: Express.Request["user"],
  conversation: { campaignId: string; creatorId: string; brandId: string },
) {
  // Brands always have access; only restrict creators
  if (!user?.creatorProfile) return;
  const creatorId = user.creatorProfile.id;
  // Look for any valid collaboration between this creator and the conversation's brand
  const collaborations = await prisma.collaboration.findMany({
    where: {
      creatorId,
      campaign: { brandId: conversation.brandId },
    },
    select: { status: true },
  });
  const hasAllowed = collaborations.some((c) => CREATOR_ALLOWED_COLLAB_STATUSES.has(c.status));
  if (!hasAllowed) {
    throw new HttpError(
      403,
      "Messaging is available only after your application is accepted.",
    );
  }
}

messageRouter.post(
  "/find-or-create",
  asyncHandler(async (req, res) => {
    const { campaignId, creatorId } = z.object({ campaignId: z.string(), creatorId: z.string() }).parse(req.body);
    const brandId = req.user?.brandProfile?.id;
    if (!brandId) throw new HttpError(400, "Brand profile required");
    const conversation = await ensureConversation(campaignId, brandId, creatorId);
    res.json({ conversationId: conversation.id });
  }),
);

messageRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const t0 = performance.now();
    const brandId = req.user?.brandProfile?.id;
    const creatorId = req.user?.creatorProfile?.id;
    if (!brandId && !creatorId) {
      (req as any)._perfBreakdown = `primary=0ms enrich=0ms (0 items)`;
      res.json({ conversations: [] });
      return;
    }
    const conversations = await prisma.conversation.findMany({
      where: {
        OR: [...(brandId ? [{ brandId }] : []), ...(creatorId ? [{ creatorId }] : [])],
      },
      include: {
        campaign: { select: { id: true, title: true, status: true, endDate: true, brand: { select: { companyName: true } } } },
        messages: { orderBy: { createdAt: "desc" }, take: 1 },
      },
      orderBy: { createdAt: "desc" },
    });
    const tPrimary = performance.now();

    if (conversations.length === 0) {
      (req as any)._perfBreakdown = `primary=${Math.round(tPrimary - t0)}ms enrich=0ms (0 items)`;
      res.json({ conversations: [] });
      return;
    }

    const creatorIds = [...new Set(conversations.map((item) => item.creatorId))];
    const brandIds = [...new Set(conversations.map((item) => item.brandId))];

    // Deduplicate unique campaignId + creatorId pairs
    const seenPairs = new Set<string>();
    const uniquePairs: Array<{ campaignId: string; creatorId: string }> = [];
    for (const c of conversations) {
      const key = `${c.campaignId}\0${c.creatorId}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        uniquePairs.push({ campaignId: c.campaignId, creatorId: c.creatorId });
      }
    }

    // Bounded enrichment: at most 2 concurrent queries per batch
    const tEnrichStart = performance.now();

    // Wave 1: creators and brands
    const [creators, brands] = await Promise.all([
      creatorIds.length > 0
        ? prisma.creatorProfile.findMany({
            where: { id: { in: creatorIds } },
            select: {
              id: true,
              name: true,
              profileImage: true,
              bannerImage: true,
              city: true,
              niche: true,
              bio: true,
              totalFollowers: true,
              socialPlatforms: true,
              socialLinks: true,
              followerCounts: true,
              followerRanges: true,
            },
          })
        : Promise.resolve([]),
      brandIds.length > 0
        ? prisma.brandProfile.findMany({
            where: { id: { in: brandIds } },
            select: {
              id: true,
              companyName: true,
              companyLogo: true,
              bannerImage: true,
              websiteUrl: true,
              niche: true,
              employeeSize: true,
              businessDescription: true,
              socialLinks: true,
            },
          })
        : Promise.resolve([]),
    ]);

    // Wave 2: collaborations and payments
    const [collaborations, payments] = await Promise.all([
      uniquePairs.length > 0
        ? prisma.collaboration.findMany({
            where: { OR: uniquePairs },
            include: {
              agreement: { select: { id: true, status: true } },
            },
          })
        : Promise.resolve([]),
      uniquePairs.length > 0
        ? prisma.payment.findMany({
            where: {
              type: "INITIAL_HELD",
              OR: uniquePairs,
            },
            select: { campaignId: true, creatorId: true, initialStatus: true },
          })
        : Promise.resolve([]),
    ]);
    const tEnrichEnd = performance.now();

    // Index enrichment collections into Maps for O(1) lookup
    // Preserving first-match behavior via map.has() check
    const creatorMap = new Map<string, (typeof creators)[number]>();
    for (const c of creators) {
      if (!creatorMap.has(c.id)) {
        creatorMap.set(c.id, c);
      }
    }

    const brandMap = new Map<string, (typeof brands)[number]>();
    for (const b of brands) {
      if (!brandMap.has(b.id)) {
        brandMap.set(b.id, b);
      }
    }

    const collaborationMap = new Map<string, (typeof collaborations)[number]>();
    for (const c of collaborations) {
      const key = `${c.campaignId}\0${c.creatorId}`;
      if (!collaborationMap.has(key)) {
        collaborationMap.set(key, c);
      }
    }

    const paymentMap = new Map<string, (typeof payments)[number]>();
    for (const p of payments) {
      const key = `${p.campaignId}\0${p.creatorId}`;
      if (!paymentMap.has(key)) {
        paymentMap.set(key, p);
      }
    }

    // Sort conversations so that the ones with the newest messages appear first
    const mapped = conversations.map((conversation) => {
      const pairKey = `${conversation.campaignId}\0${conversation.creatorId}`;
      const collab = collaborationMap.get(pairKey);
      const payment = paymentMap.get(pairKey);
      const latestMsgTime = conversation.messages[0]?.createdAt
        ? new Date(conversation.messages[0].createdAt).getTime()
        : new Date(conversation.createdAt).getTime();

      return {
        ...conversation,
        creator: creatorMap.get(conversation.creatorId) ?? null,
        brand: brandMap.get(conversation.brandId) ?? null,
        collaboration: collab
          ? {
              ...collab,
              initialPaymentStatus: payment?.initialStatus ?? null,
            }
          : null,
        _latestTime: latestMsgTime,
      };
    });

    mapped.sort((a, b) => b._latestTime - a._latestTime);

    (req as any)._perfBreakdown = `primary=${Math.round(tPrimary - t0)}ms enrich=${Math.round(tEnrichEnd - tEnrichStart)}ms (${conversations.length} items)`;
    res.json({
      conversations: mapped.map(({ _latestTime, ...conv }) => conv),
    });
  }),
);

messageRouter.get(
  "/:id/messages",
  asyncHandler(async (req, res) => {
    const t0 = performance.now();
    // Step 1: Fetch conversation and campaign details
    const conversation = await prisma.conversation.findUnique({
      where: { id: String(req.params.id) },
      include: {
        campaign: {
          select: {
            id: true,
            title: true,
            status: true,
            endDate: true,
            productName: true,
            productDetails: true,
            description: true,
            deliverables: true,
            requirements: true,
            instructions: true,
            performanceTerms: true,
            estimatedPrice: true,
          },
        },
      },
    });

    // Step 2: Synchronous access check
    if (!conversation || !canAccess(req.user, conversation)) {
      throw new HttpError(404, "Conversation not found");
    }

    // Step 3: Fetch collaboration needed for both authorization & response
    const collaboration = await prisma.collaboration.findUnique({
      where: {
        campaignId_creatorId: {
          campaignId: conversation.campaignId,
          creatorId: conversation.creatorId,
        },
      },
      include: {
        campaign: { select: { brandId: true } },
        creator: {
          select: {
            id: true,
            name: true,
            profileImage: true,
            bannerImage: true,
            city: true,
            niche: true,
            bio: true,
            totalFollowers: true,
            socialPlatforms: true,
            socialLinks: true,
            followerCounts: true,
            followerRanges: true,
          },
        },
        agreement: {
          select: {
            id: true,
            status: true,
            agreementData: true,
            brandSignedAt: true,
            creatorSignedAt: true,
            creatorSignatureName: true,
            pdfKey: true,
            signedPdfKey: true,
          },
        },
      },
    });

    // Step 4: Strict authorization check BEFORE fetching messages
    // If the requester is a creator, verify permission
    if (req.user?.creatorProfile) {
      const isAllowedDirect =
        collaboration &&
        CREATOR_ALLOWED_COLLAB_STATUSES.has(collaboration.status) &&
        collaboration.campaign.brandId === conversation.brandId;

      if (!isAllowedDirect) {
        // Fall back to brand-level check across all collaborations
        await assertCreatorMessagingPermission(req.user, conversation);
      }
    }

    const tAuthAndCollab = performance.now();

    // Step 5: Detail queries batched with at most 2 concurrent queries per batch
    // Batch 1: brandProfile + payment (2 queries)
    const [brand, payment] = await Promise.all([
      prisma.brandProfile.findUnique({
        where: { id: conversation.brandId },
        select: {
          id: true,
          companyName: true,
          companyLogo: true,
          bannerImage: true,
          websiteUrl: true,
          niche: true,
          employeeSize: true,
          businessDescription: true,
          socialLinks: true,
        },
      }),
      prisma.payment.findFirst({
        where: { campaignId: conversation.campaignId, creatorId: conversation.creatorId, type: "INITIAL_HELD" },
        select: { id: true, initialStatus: true, amount: true },
      }),
    ]);

    // Batch 2: messages (1 query)
    const messages = await prisma.message.findMany({
      where: { conversationId: conversation.id },
      orderBy: { createdAt: "asc" },
      include: { sender: { select: { id: true, role: true } } },
    });
    const tEnd = performance.now();

    (req as any)._perfBreakdown = `conv=${Math.round(tAuthAndCollab - t0)}ms details=${Math.round(tEnd - tAuthAndCollab)}ms (${messages.length} msgs)`;

    // Step 6: Direct reuse of verified collaboration record in response
    res.json({
      conversation: {
        ...conversation,
        brand,
        collaboration: collaboration
          ? {
              ...collaboration,
              payment: payment ?? null,
            }
          : null,
      },
      messages,
    });
  }),
);

messageRouter.post(
  "/:id/messages",
  upload.single("file"),
  asyncHandler(async (req, res) => {
    const conversation = await prisma.conversation.findUnique({
      where: { id: String(req.params.id) },
      include: { campaign: { select: { title: true } } },
    });
    if (!conversation || !canAccess(req.user, conversation)) throw new HttpError(404, "Conversation not found");
    await assertCreatorMessagingPermission(req.user, conversation);

    let content: string;
    let mediaKey: string | undefined;
    let mediaMimeType: string | undefined;

    if (req.file) {
      if (!MESSAGE_MEDIA_TYPES.has(req.file.mimetype)) {
        throw new HttpError(400, "Only photos (JPEG, PNG, WebP, GIF) or videos (MP4, MOV, WebM) are allowed");
      }
      const detected = detectFileSignature(req.file.buffer);
      if (!detected || !MESSAGE_MEDIA_TYPES.has(detected.mime)) {
        throw new HttpError(400, "File content is unrecognized, corrupt or not allowed");
      }
      const ext = detected.ext;
      mediaKey = `messages/${conversation.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      mediaMimeType = detected.mime;
      await writeUpload(mediaKey, req.file.buffer, mediaMimeType);
      const caption = typeof req.body.content === "string" ? req.body.content.trim().slice(0, 2000) : "";
      content = caption || (detected.mime.startsWith("video/") ? "Shared a video" : "Shared a photo");
    } else {
      const body = z.object({ content: z.string().trim().min(1).max(2000) }).parse(req.body);
      content = body.content;
    }

    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        senderId: req.user!.id,
        content,
        mediaKey,
        mediaMimeType,
      },
    });
    // Notify the other party
    const senderUserId = req.user!.id;
    const otherUserId = req.user!.brandProfile
      ? await prisma.creatorProfile
          .findUnique({ where: { id: conversation.creatorId }, select: { userId: true } })
          .then((c) => c?.userId)
      : await prisma.brandProfile
          .findUnique({ where: { id: conversation.brandId }, select: { userId: true } })
          .then((b) => b?.userId);
    if (otherUserId && otherUserId !== senderUserId) {
      void createNotification({
        userId: otherUserId,
        title: "New message",
        message: `New message in "${conversation.campaign?.title ?? "campaign"}"`,
        type: "MESSAGE",
        link: req.user!.brandProfile
          ? `/brand/messages/${conversation.id}`
          : `/creator/messages/${conversation.id}`,
      });
    }
    res.status(201).json({ message });
  }),
);

messageRouter.delete(
  "/:id/messages/:messageId",
  asyncHandler(async (req, res) => {
    const conversation = await prisma.conversation.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!conversation || !canAccess(req.user, conversation)) throw new HttpError(404, "Conversation not found");
    await assertCreatorMessagingPermission(req.user, conversation);

    const message = await prisma.message.findFirst({
      where: {
        id: String(req.params.messageId),
        conversationId: conversation.id,
      },
    });
    if (!message) throw new HttpError(404, "Message not found");
    if (message.senderId !== req.user!.id) throw new HttpError(403, "You can only delete your own messages");

    if (message.mediaKey) {
      try {
        await deleteUpload(message.mediaKey);
      } catch {
        // File may already be missing
      }
    }

    await prisma.message.delete({ where: { id: message.id } });
    res.status(204).end();
  }),
);
