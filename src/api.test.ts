import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { hashPassword } from "./auth.js";
import { prisma } from "./db.js";
import { cleanupTestDatabase } from "./test-helpers.js";
import {
  createTestLifecycle,
  drainPendingApplicationWork,
  type TestLifecycle,
} from "./test-work-tracker.js";

const app = createApp();

let registerPhoneSeq = 9876500000;
let activeTestLifecycle: TestLifecycle | null = null;

beforeEach(async () => {
  activeTestLifecycle?.deactivate("superseded by next test beforeEach");
  activeTestLifecycle = null;
  registerPhoneSeq = 9876500000;
  // Phase 2B: single atomic TRUNCATE replaces 16 sequential deleteMany calls.
  // All 20 application tables are schema-qualified; _prisma_migrations is excluded.
  await cleanupTestDatabase();
});

afterEach(() => {
  activeTestLifecycle?.deactivate("test finished or timed out (afterEach)");
  activeTestLifecycle = null;
});

afterAll(async () => {
  try {
    await drainPendingApplicationWork(5000);
  } catch (error) {
    console.error("[api.test] Drain failed in afterAll; skipping prisma.$disconnect():", error);
    throw error;
  }
  await prisma.$disconnect();
});

type SupertestAgent = ReturnType<typeof request.agent>;

function guardAgent(agent: SupertestAgent, lifecycle: TestLifecycle): SupertestAgent {
  const methods = ["get", "post", "put", "patch", "delete"] as const;
  for (const method of methods) {
    const original = agent[method].bind(agent) as (url: string, ...args: unknown[]) => ReturnType<SupertestAgent["get"]>;
    (agent as unknown as Record<string, unknown>)[method] = (url: string, ...args: unknown[]) => {
      lifecycle.assertActive(`${method.toUpperCase()} ${url}`);
      return original(url, ...args);
    };
  }
  return agent;
}

function guardedRequest(lifecycle: TestLifecycle) {
  const client = request(app);
  const methods = ["get", "post", "put", "patch", "delete"] as const;
  return {
    get: (url: string) => {
      lifecycle.assertActive(`GET ${url}`);
      return client.get(url);
    },
    post: (url: string) => {
      lifecycle.assertActive(`POST ${url}`);
      return client.post(url);
    },
    put: (url: string) => {
      lifecycle.assertActive(`PUT ${url}`);
      return client.put(url);
    },
    patch: (url: string) => {
      lifecycle.assertActive(`PATCH ${url}`);
      return client.patch(url);
    },
    delete: (url: string) => {
      lifecycle.assertActive(`DELETE ${url}`);
      return client.delete(url);
    },
  } satisfies Pick<typeof client, (typeof methods)[number]>;
}

async function runWithLifecycle(name: string, fn: (lifecycle: TestLifecycle) => Promise<void>): Promise<void> {
  const lifecycle = createTestLifecycle(name);
  activeTestLifecycle = lifecycle;
  try {
    await fn(lifecycle);
  } catch (error) {
    if (!lifecycle.isActive()) {
      console.error(`[api.test] Stale callback '${name}' rejected after lifecycle ended:`, error);
      return;
    }
    throw error;
  } finally {
    lifecycle.deactivate("test callback settled");
    if (activeTestLifecycle === lifecycle) {
      activeTestLifecycle = null;
    }
  }
}

async function register(lifecycle: TestLifecycle, email: string, role: "BRAND" | "CREATOR") {
  lifecycle.assertActive(`register(${role})`);
  registerPhoneSeq += 1;
  const agent = guardAgent(request.agent(app), lifecycle);
  const response = await agent.post("/api/auth/register").send({
    email,
    phone: String(registerPhoneSeq),
    password: "Password123!",
    role,
  });
  expect(response.status).toBe(201);
  if (role === "CREATOR") {
    const userId = response.body.user?.id as string | undefined;
    expect(userId).toBeTruthy();
    lifecycle.assertActive("prisma.socialAccount.create");
    await prisma.socialAccount.create({
      data: {
        userId: userId!,
        platform: "Instagram",
        providerId: `ig-${email}`,
        username: "aanya",
        displayName: "Aanya",
        profileUrl: "https://instagram.com/aanya",
        followers: 10000,
      },
    });
  }
  return agent;
}

const brandProfile = {
  companyName: "Northstar",
  websiteUrl: "https://northstar.example",
  niche: "Fitness",
  employeeSize: "11-50",
  role: "Marketing",
  businessDescription: "Training gear for home workouts.",
  socialLinks: { instagram: "https://instagram.com/northstar" },
};

const creatorProfile = {
  name: "Aanya Shah",
  bio: "Strength training and product films.",
  city: "Mumbai",
  niche: "Fitness",
  gpayUpi: "+919876543210",
  socialPlatforms: ["Instagram"],
  socialLinks: { instagram: "https://instagram.com/aanya" },
  followerCounts: { Instagram: 10000 },
  engagementRate: 4.2,
  pricing: 15000,
};

function futureCampaign(type: "PUBLIC" | "PRIVATE", end = "2099-01-02") {
  return {
    title: `${type} campaign`,
    productName: "Band Set",
    productDetails: "Resistance bands",
    description: "Show a workout with the bands.",
    campaignType: type,
    niche: "Fitness",
    platform: "Instagram",
    estimatedPrice: 25000,
    creatorSlots: 1,
    startDate: "2099-01-01",
    endDate: end,
    deliverables: "1 reel",
    requirements: "Include the product.",
    publish: true,
  };
}

async function setupBrandAndCreator(
  lifecycle: TestLifecycle,
  brandEmail: string,
  creatorEmail: string,
) {
  const brand = await register(lifecycle, brandEmail, "BRAND");
  await brand.put("/api/brand/profile").send(brandProfile);
  const creator = await register(lifecycle, creatorEmail, "CREATOR");
  await creator.put("/api/creator/profile").send(creatorProfile);
  return { brand, creator };
}

async function setupSignedCollaboration(
  lifecycle: TestLifecycle,
  brandEmail: string,
  creatorEmail: string,
) {
  const { brand, creator } = await setupBrandAndCreator(lifecycle, brandEmail, creatorEmail);

  const created = await brand.post("/api/campaigns").send(futureCampaign("PUBLIC"));
  const campaignId = created.body.campaign.id as string;
  const application = await creator.post(`/api/campaigns/${campaignId}/apply`).send({ message: "I can film this." });
  expect(application.status).toBe(201);
  const accepted = await brand.put(`/api/applications/${application.body.application.id}`).send({ status: "ACCEPTED" });
  expect(accepted.status).toBe(200);

  const me = await creator.get("/api/auth/me");
  lifecycle.assertActive("prisma.creatorProfile.findUnique");
  const creatorProfileRow = await prisma.creatorProfile.findUnique({ where: { userId: me.body.user.id } });
  const agreement = await brand.post("/api/agreements").send({
    campaignId,
    creatorId: creatorProfileRow!.id,
    initialPayment: 25000,
    performanceAmount: 5000,
    performanceTerms: "Paid directly after the views are counted.",
    deliverables: "1 reel",
    contentRequirements: "Show the product in use.",
  });
  expect(agreement.status).toBe(201);

  const signed = await creator.post(`/api/agreements/${agreement.body.agreement.id}/sign`).send({
    signatureName: "Aanya Shah",
    consent: true,
  });
  expect(signed.body.agreement.status).toBe("ACTIVE");

  return { brand, creator, campaignId, agreementId: agreement.body.agreement.id as string };
}

describe("authentication", () => {
  it("registers, rejects duplicate emails, and rejects bad passwords", () =>
    runWithLifecycle("registers, rejects duplicate emails, and rejects bad passwords", async (lifecycle) => {
      await register(lifecycle, "brand@example.com", "BRAND");
      const duplicate = await guardedRequest(lifecycle).post("/api/auth/register").send({
        email: "brand@example.com",
        phone: "9123456789",
        password: "Password123!",
        role: "BRAND",
      });
      expect(duplicate.status).toBe(409);

      const invalid = await guardedRequest(lifecycle).post("/api/auth/login").send({
        email: "brand@example.com",
        password: "wrong-password",
      });
      expect(invalid.status).toBe(401);

      const hidden = await guardedRequest(lifecycle).get("/api/brand/profile");
      expect(hidden.status).toBe(401);
    }), 20_000);

  it("sends and verifies a phone code", () =>
    runWithLifecycle("sends and verifies a phone code", async (lifecycle) => {
      const sent = await guardedRequest(lifecycle).post("/api/auth/phone/send").send({ phone: "9876543210" });
      expect(sent.status).toBe(200);
      expect(sent.body.devCode).toMatch(/^\d{6}$/);
      const verified = await guardedRequest(lifecycle).post("/api/auth/phone/verify").send({
        phone: "9876543210",
        code: sent.body.devCode,
        role: "CREATOR",
      });
      expect(verified.status).toBe(200);
      expect(verified.body.user.role).toBe("CREATOR");
    }), 15_000);

  it("stops a creator from opening the brand area", () =>
    runWithLifecycle("stops a creator from opening the brand area", async (lifecycle) => {
      const creator = await register(lifecycle, "creator@example.com", "CREATOR");
      const response = await creator.post("/api/campaigns").send(futureCampaign("PUBLIC"));
      expect(response.status).toBe(403);
    }), 15_000);
});

describe("campaigns, agreements, and payments", () => {
  it("hides private campaigns from creators", () =>
    runWithLifecycle("hides private campaigns from creators", async (lifecycle) => {
      const { brand, creator } = await setupBrandAndCreator(lifecycle, "owner@example.com", "talent@example.com");

      const publicCampaign = await brand.post("/api/campaigns").send(futureCampaign("PUBLIC"));
      const privateCampaign = await brand.post("/api/campaigns").send(futureCampaign("PRIVATE"));
      expect(publicCampaign.status).toBe(201);
      expect(privateCampaign.status).toBe(201);

      const list = await creator.get("/api/creator/campaigns");
      expect(list.body.campaigns.map((item: { id: string }) => item.id)).toContain(publicCampaign.body.campaign.id);
      expect(list.body.campaigns.map((item: { id: string }) => item.id)).not.toContain(privateCampaign.body.campaign.id);

      const hidden = await creator.get(`/api/campaigns/${privateCampaign.body.campaign.id}`);
      expect(hidden.status).toBe(404);
    }), 30_000);

  it("blocks applications to expired campaigns", () =>
    runWithLifecycle("blocks applications to expired campaigns", async (lifecycle) => {
      const { brand, creator } = await setupBrandAndCreator(
        lifecycle,
        "expired-owner@example.com",
        "expired-talent@example.com",
      );

      const expired = await brand.post("/api/campaigns").send({
        ...futureCampaign("PUBLIC"),
        title: "Expired campaign",
        startDate: "2000-01-01",
        endDate: "2000-01-02",
      });
      const applyExpired = await creator.post(`/api/campaigns/${expired.body.campaign.id}/apply`).send({ message: "Hi" });
      expect(applyExpired.status).toBe(400);
    }), 30_000);

  it("forms an agreement, blocks outsider PDF access, and signs it", () =>
    runWithLifecycle("forms an agreement, blocks outsider PDF access, and signs it", async (lifecycle) => {
      const { brand, creator } = await setupBrandAndCreator(
        lifecycle,
        "agree-brand@example.com",
        "agree-creator@example.com",
      );
      const outsider = await register(lifecycle, "agree-outsider@example.com", "CREATOR");
      await outsider.put("/api/creator/profile").send({ ...creatorProfile, name: "Other Creator" });

      const created = await brand.post("/api/campaigns").send(futureCampaign("PUBLIC"));
      const campaignId = created.body.campaign.id as string;
      const application = await creator.post(`/api/campaigns/${campaignId}/apply`).send({ message: "I can film this." });
      expect(application.status).toBe(201);
      const accepted = await brand.put(`/api/applications/${application.body.application.id}`).send({ status: "ACCEPTED" });
      expect(accepted.status).toBe(200);

      const me = await creator.get("/api/auth/me");
      lifecycle.assertActive("prisma.creatorProfile.findUnique");
      const creatorProfileRow = await prisma.creatorProfile.findUnique({ where: { userId: me.body.user.id } });
      const agreement = await brand.post("/api/agreements").send({
        campaignId,
        creatorId: creatorProfileRow!.id,
        initialPayment: 25000,
        performanceAmount: 5000,
        performanceTerms: "Paid directly after the views are counted.",
        deliverables: "1 reel",
        contentRequirements: "Show the product in use.",
      });
      expect(agreement.status).toBe(201);

      const forbiddenPdf = await outsider.get(`/api/agreements/${agreement.body.agreement.id}/pdf`);
      expect({ status: forbiddenPdf.status, body: forbiddenPdf.body }).toEqual({
        status: 404,
        body: { error: "Agreement not found" },
      });

      const signed = await creator.post(`/api/agreements/${agreement.body.agreement.id}/sign`).send({
        signatureName: "Aanya Shah",
        consent: true,
      });
      expect(signed.body.agreement.status).toBe("ACTIVE");
    }), 45_000);

  it("runs escrow holding, submission review, and disbursal", () =>
    runWithLifecycle("runs escrow holding, submission review, and disbursal", async (lifecycle) => {
      const { brand, creator, campaignId } = await setupSignedCollaboration(
        lifecycle,
        "pay-brand@example.com",
        "pay-creator@example.com",
      );
      const outsider = await register(lifecycle, "outsider@example.com", "CREATOR");
      await outsider.put("/api/creator/profile").send({ ...creatorProfile, name: "Other Creator" });

      const payments = await brand.get("/api/payments");
      const initial = payments.body.payments.find((item: { type: string }) => item.type === "INITIAL_HELD");
      expect(initial.amount).toBe(2500000);
      expect(initial.currency).toBe("INR");
      const paid = await brand.post("/api/payments/initial").send({ paymentId: initial.id });
      expect(paid.body.payment.initialStatus).toBe("PAYMENT_SUBMITTED");

      lifecycle.assertActive("prisma.user.create");
      await prisma.user.create({
        data: {
          email: "ops@example.com",
          phone: "+919000000001",
          passwordHash: await hashPassword("Password123!"),
          authProvider: "EMAIL",
          role: "ADMIN",
        },
      });
      const admin = guardAgent(request.agent(app), lifecycle);
      await admin.post("/api/auth/login").send({ email: "ops@example.com", password: "Password123!" });
      await admin.post(`/api/admin/payments/${initial.id}/confirm-deposit`);

      const outsiderRelease = await outsider.post(`/api/payments/${initial.id}/request-release`);
      expect(outsiderRelease.status).toBe(404);

      const submitted = await creator
        .post("/api/submissions")
        .field("campaignId", campaignId)
        .field("socialUrl", "https://instagram.com/p/example")
        .field("notes", "Posted today");
      expect(submitted.status).toBe(201);
      await brand.post(`/api/submissions/${submitted.body.submission.id}/review`).send({ decision: "APPROVED" });
      const requested = await creator.post(`/api/payments/${initial.id}/request-release`);
      expect(requested.body.payment.initialStatus).toBe("RELEASE_REQUESTED");
      const authorized = await brand.post(`/api/payments/${initial.id}/release`);
      expect(authorized.body.payment.initialStatus).toBe("RELEASE_AUTHORIZED");
      const released = await admin.post(`/api/admin/payments/${initial.id}/confirm-disbursal`);
      expect(released.body.payment.initialStatus).toBe("RELEASED");

      const direct = payments.body.payments.find((item: { type: string }) => item.type === "PERFORMANCE_DIRECT");
      const marked = await brand.post(`/api/payments/${direct.id}/mark-direct`);
      expect(marked.body.payment.performanceStatus).toBe("PAID_DIRECTLY");
    }), 60_000);
});
