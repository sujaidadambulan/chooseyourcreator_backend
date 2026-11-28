import { Router } from "express";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { config } from "../config.js";
import { requireRole, requireUser } from "../auth.js";
import { prisma } from "../db.js";
import {
  assertAgreementTransition,
  assertCollaborationTransition,
  assertInitialPaymentTransition,
  canReleaseInitialPayment,
} from "../domain.js";
import { asyncHandler, HttpError } from "../http.js";
import { createRazorpayOrder, verifyRazorpayWebhook } from "../payments.js";
import { notifyBrand, notifyCreator } from "../notifications.js";
import { formatInr } from "../shared/index.js";

export const paymentRouter = Router();

export const paymentWebhook = asyncHandler(async (req, res) => {
  const raw = req.body as Buffer;
  const signature = req.header("x-razorpay-signature");
  if (!verifyRazorpayWebhook(raw, signature)) throw new HttpError(400, "Invalid webhook signature");
  const event = JSON.parse(raw.toString()) as {
    event?: string;
    payload?: { payment?: { entity?: { order_id?: string; id?: string } } };
  };
  if (event.event === "payment.captured") {
    const orderId = event.payload?.payment?.entity?.order_id;
    const paymentId = event.payload?.payment?.entity?.id;
    if (orderId) {
      const payment = await prisma.payment.findFirst({
        where: { providerReference: orderId, type: "INITIAL_HELD" },
      });
      if (payment?.initialStatus === "PENDING") {
        assertInitialPaymentTransition("PENDING", "HELD");
        await prisma.payment.update({
          where: { id: payment.id },
          data: { initialStatus: "HELD", providerPaymentId: paymentId },
        });
        const collaboration = await prisma.collaboration.findUnique({
          where: { campaignId_creatorId: { campaignId: payment.campaignId, creatorId: payment.creatorId } },
        });
        if (collaboration?.status === "PAYMENT_PENDING") {
          assertCollaborationTransition(collaboration.status, "ACTIVE");
          await prisma.collaboration.update({ where: { id: collaboration.id }, data: { status: "ACTIVE" } });
        }
      }
    }
  }
  res.json({ ok: true });
});

paymentRouter.use(requireUser);

paymentRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const t0 = performance.now();
    const brandId = req.user?.brandProfile?.id;
    const creatorId = req.user?.creatorProfile?.id;
    const payments = await prisma.payment.findMany({
      where: brandId ? { brandId } : { creatorId: creatorId ?? "none" },
      include: {
        campaign: {
          select: {
            id: true,
            title: true,
            status: true,
            endDate: true,
            brand: { select: { id: true, companyName: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    const tPrimary = performance.now();

    if (payments.length === 0) {
      (req as any)._perfBreakdown = `primary=${Math.round(tPrimary - t0)}ms enrich=0ms (0 items)`;
      res.json({ payments: [] });
      return;
    }

    const creatorIds = [...new Set(payments.map((item) => item.creatorId))];

    // Deduplicate unique campaignId + creatorId pairs using null-byte composite key
    const seenPairs = new Set<string>();
    const uniquePairs: Array<{ campaignId: string; creatorId: string }> = [];
    for (const p of payments) {
      const key = `${p.campaignId}\0${p.creatorId}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        uniquePairs.push({ campaignId: p.campaignId, creatorId: p.creatorId });
      }
    }

    // Bounded enrichment: at most 2 concurrent queries per batch
    const tEnrichStart = performance.now();

    // Wave 1: creators and agreements
    const [creators, agreements] = await Promise.all([
      creatorIds.length > 0
        ? prisma.creatorProfile.findMany({
          where: { id: { in: creatorIds } },
          select: { id: true, name: true, profileImage: true },
        })
        : Promise.resolve([]),
      uniquePairs.length > 0
        ? prisma.agreement.findMany({
          where: { OR: uniquePairs },
          select: {
            id: true,
            campaignId: true,
            creatorId: true,
            status: true,
            brandSignedAt: true,
            creatorSignedAt: true,
            performanceTiers: true,
            agreementData: true,
          },
        })
        : Promise.resolve([]),
    ]);

    // Wave 2: collaborations and approved submissions
    const [collaborations, approvedSubmissions] = await Promise.all([
      uniquePairs.length > 0
        ? prisma.collaboration.findMany({
          where: { OR: uniquePairs },
          select: {
            id: true,
            campaignId: true,
            creatorId: true,
            status: true,
            review: { select: { id: true } },
          },
        })
        : Promise.resolve([]),
      uniquePairs.length > 0
        ? prisma.submission.findMany({
          where: { status: "APPROVED", OR: uniquePairs },
          select: { id: true, campaignId: true, creatorId: true },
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

    const agreementMap = new Map<string, (typeof agreements)[number]>();
    for (const a of agreements) {
      const key = `${a.campaignId}\0${a.creatorId}`;
      if (!agreementMap.has(key)) {
        agreementMap.set(key, a);
      }
    }

    const collaborationMap = new Map<string, (typeof collaborations)[number]>();
    for (const c of collaborations) {
      const key = `${c.campaignId}\0${c.creatorId}`;
      if (!collaborationMap.has(key)) {
        collaborationMap.set(key, c);
      }
    }

    const approvedSubmissionSet = new Set<string>();
    for (const s of approvedSubmissions) {
      approvedSubmissionSet.add(`${s.campaignId}\0${s.creatorId}`);
    }

    const enrichedPayments = payments.map((payment) => {
      const pairKey = `${payment.campaignId}\0${payment.creatorId}`;
      const agreement = agreementMap.get(pairKey);
      const collaboration = collaborationMap.get(pairKey);
      const isApproved = approvedSubmissionSet.has(pairKey);

      let canRequestRelease = false;
      let releaseIneligibilityReason: string | null = null;

      if (payment.type === "INITIAL_HELD") {
        if (payment.initialStatus === "HELD") {
          if (isApproved) {
            canRequestRelease = true;
          } else {
            releaseIneligibilityReason = "Submission must be approved by the brand before payment can be requested.";
          }
        } else if (payment.initialStatus === "PENDING") {
          releaseIneligibilityReason = "Initial payment has not been deposited by the brand yet.";
        } else if (payment.initialStatus === "RELEASE_REQUESTED") {
          releaseIneligibilityReason = "Payment release request is currently pending brand approval.";
        } else if (payment.initialStatus === "RELEASED") {
          releaseIneligibilityReason = "Payment has already been released.";
        } else if (payment.initialStatus === "REFUNDED") {
          releaseIneligibilityReason = "This payment was refunded.";
        } else if (payment.initialStatus === "FAILED") {
          releaseIneligibilityReason = "Initial deposit failed.";
        }
      }

      return {
        ...payment,
        creatorName: creatorMap.get(payment.creatorId)?.name ?? "",
        collaborationId: collaboration?.id ?? null,
        hasReviewed: Boolean(collaboration?.review),
        agreementId: agreement?.id ?? null,
        performanceTiers: (agreement?.performanceTiers as unknown[]) ?? (agreement?.agreementData as Record<string, unknown>)?.performanceTiers ?? [],
        agreementStatus: agreement?.status ?? null,
        collaborationStatus: collaboration?.status ?? null,
        submissionApproved: isApproved,
        canRequestRelease,
        releaseIneligibilityReason,
      };
    });

    (req as any)._perfBreakdown = `primary=${Math.round(tPrimary - t0)}ms enrich=${Math.round(tEnrichEnd - tEnrichStart)}ms (${payments.length} items)`;
    res.json({ payments: enrichedPayments });
  }),
);

paymentRouter.post(
  "/initial",
  requireRole("BRAND"),
  asyncHandler(async (req, res) => {
    const body = z.object({
      paymentId: z.string(),
      offlineReference: z.string().optional(),
    }).parse(req.body);
    const brandId = req.user?.brandProfile?.id;
    const payment = await prisma.payment.findUnique({ where: { id: body.paymentId } });
    if (!payment || payment.brandId !== brandId || payment.type !== "INITIAL_HELD") {
      throw new HttpError(404, "Payment not found");
    }
    if (payment.initialStatus !== "PENDING" && payment.initialStatus !== "FAILED") {
      throw new HttpError(400, "This payment has already been made or submitted");
    }

    assertInitialPaymentTransition(payment.initialStatus, "PAYMENT_SUBMITTED");
    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        initialStatus: "PAYMENT_SUBMITTED",
        offlineReference: body.offlineReference || "Direct Offline Transfer",
      },
    });

    res.json({ payment: updated, message: "Payment submitted. Awaiting admin verification." });
  }),
);

paymentRouter.post(
  "/:id/request-release",
  requireRole("CREATOR"),
  asyncHandler(async (req, res) => {
    const creatorId = req.user?.creatorProfile?.id;
    const payment = await prisma.payment.findUnique({ where: { id: String(req.params.id) } });
    if (!payment || payment.creatorId !== creatorId || payment.type !== "INITIAL_HELD" || !payment.initialStatus) {
      throw new HttpError(404, "Payment not found");
    }
    const approved = await prisma.submission.findFirst({
      where: { campaignId: payment.campaignId, creatorId: payment.creatorId, status: "APPROVED" },
    });
    const decision = canReleaseInitialPayment({
      paymentStatus: payment.initialStatus,
      submissionApproved: Boolean(approved),
    });
    if (!decision.ok) throw new HttpError(400, decision.reason);
    assertInitialPaymentTransition(payment.initialStatus, "RELEASE_REQUESTED");
    const collaboration = await prisma.collaboration.findUnique({
      where: { campaignId_creatorId: { campaignId: payment.campaignId, creatorId: payment.creatorId } },
    });
    if (!collaboration) throw new HttpError(400, "Collaboration record is missing");
    assertCollaborationTransition(collaboration.status, "PAYMENT_REQUESTED");
    const [updated] = await prisma.$transaction([
      prisma.payment.update({ where: { id: payment.id }, data: { initialStatus: "RELEASE_REQUESTED" } }),
      prisma.collaboration.update({ where: { id: collaboration.id }, data: { status: "PAYMENT_REQUESTED" } }),
    ]);
    // Notify brand that creator requested payment release
    void notifyBrand(payment.brandId, {
      title: "Payment release requested",
      message: `A creator requested release of ${formatInr(payment.amount)} from escrow. Please review and approve.`,
      type: "PAYMENT",
      link: `/brand/payments`,
    });
    res.json({ payment: updated });
  }),
);

paymentRouter.post(
  "/:id/release",
  requireRole("BRAND"),
  asyncHandler(async (req, res) => {
    const brandId = req.user?.brandProfile?.id;
    const payment = await prisma.payment.findUnique({ where: { id: String(req.params.id) } });
    if (!payment || payment.brandId !== brandId || payment.type !== "INITIAL_HELD" || payment.initialStatus !== "RELEASE_REQUESTED") {
      throw new HttpError(400, "This payment is not ready to release");
    }

    // Brand approves release -> moves to RELEASE_AUTHORIZED for admin disbursal
    assertInitialPaymentTransition("RELEASE_REQUESTED", "RELEASE_AUTHORIZED");
    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { initialStatus: "RELEASE_AUTHORIZED" },
    });

    res.json({
      payment: updated,
      message: "Release authorized by brand. Admin will disburse the funds directly to the creator.",
    });
  }),
);

paymentRouter.post(
  "/:id/mark-direct",
  requireRole("BRAND"),
  asyncHandler(async (req, res) => {
    const payment = await prisma.payment.findUnique({ where: { id: String(req.params.id) } });
    if (!payment || payment.brandId !== req.user?.brandProfile?.id || payment.type !== "PERFORMANCE_DIRECT") {
      throw new HttpError(404, "Payment not found");
    }
    if (payment.performanceStatus === "PAID_DIRECTLY") {
      res.json({ payment });
      return;
    }
    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { performanceStatus: "PAID_DIRECTLY" },
    });
    res.json({ payment: updated });
  }),
);

paymentRouter.post(
  "/:id/request-performance",
  requireRole("CREATOR"),
  asyncHandler(async (req, res) => {
    const creatorId = req.user?.creatorProfile?.id;
    if (!creatorId) throw new HttpError(400, "Complete your profile first");

    // Find the PERFORMANCE_DIRECT payment
    const payment = await prisma.payment.findUnique({ where: { id: String(req.params.id) } });
    if (
      !payment ||
      payment.creatorId !== creatorId ||
      payment.type !== "PERFORMANCE_DIRECT"
    ) {
      throw new HttpError(404, "Performance payment not found");
    }
    if (payment.performanceStatus === "PAID_DIRECTLY") {
      throw new HttpError(400, "Performance bonus has already been marked as paid.");
    }

    // Ensure the initial payment for this campaign/creator is released
    const initialPayment = await prisma.payment.findFirst({
      where: { campaignId: payment.campaignId, creatorId, type: "INITIAL_HELD" },
    });
    if (!initialPayment || initialPayment.initialStatus !== "RELEASED") {
      throw new HttpError(
        400,
        "Performance bonus can only be requested after the initial payment is released.",
      );
    }

    // Notify brand
    void notifyBrand(payment.brandId, {
      title: "Performance bonus requested",
      message: `A creator has requested their performance bonus of ${formatInr(payment.amount)}. Please settle directly.`,
      type: "PAYMENT",
      link: `/brand/payments`,
    });

    res.json({ payment, requested: true });
  }),
);
