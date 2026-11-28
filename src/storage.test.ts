import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { config } from "./config.js";
import { prisma } from "./db.js";
import {
  deleteUpload,
  detectFileSignature,
  readUpload,
  resetSupabaseStorageClient,
  sanitizeKey,
  setAllowLiveStorageInTest,
  writeUpload,
} from "./files.js";
import { cleanupTestDatabase } from "./test-helpers.js";
import { drainPendingApplicationWork } from "./test-work-tracker.js";

const app = createApp();

let phoneSeq = 9888800000;

// Track generated test upload keys so only test-created artifacts are cleaned
const testUploadedKeys = new Set<string>();

function trackTestUpload(key: string): string {
  if (key && typeof key === "string") {
    testUploadedKeys.add(key);
  }
  return key;
}

async function cleanupTrackedTestUploads(): Promise<void> {
  for (const key of testUploadedKeys) {
    try {
      await deleteUpload(key);
    } catch {
      // Ignore if file was already removed
    }
  }
  testUploadedKeys.clear();
}

beforeEach(async () => {
  phoneSeq = 9888800000;
  // Phase 2B: single atomic TRUNCATE replaces sequential deleteMany calls.
  // All 20 application tables are schema-qualified; _prisma_migrations is excluded.
  await cleanupTestDatabase();
  // Phase 2B Fix 2: Normal automated tests strictly disable live Supabase Storage.
  // This guarantees writeUpload / readUpload / deleteUpload use the deterministic
  // local filesystem fallback and never send remote HTTPS requests to Supabase.
  setAllowLiveStorageInTest(false);
  resetSupabaseStorageClient();
});

afterEach(async () => {
  // Phase 2B Fix 3: Ensure each test's created upload artifacts are cleaned up safely,
  // executing even if test assertions failed.
  await cleanupTrackedTestUploads();
});

afterAll(async () => {
  // Drain tracked work before cleaning up remaining artifacts or disconnecting Prisma
  try {
    await drainPendingApplicationWork(5000);
  } catch (error) {
    console.error("[storage.test] Drain failed in afterAll; skipping prisma.$disconnect():", error);
    throw error;
  }
  await cleanupTrackedTestUploads();
  setAllowLiveStorageInTest(false);
  resetSupabaseStorageClient();
  await prisma.$disconnect();
});

// Helper buffers with authentic magic bytes
const validPngBuffer = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

const validJpegBuffer = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

const validPdfBuffer = Buffer.from("%PDF-1.4\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF");

const spoofedExecutableBuffer = Buffer.from("MZ\x90\x00\x03\x00\x00\x00This is an executable not an image");
const spoofedHtmlBuffer = Buffer.from("<script>alert('xss')</script>");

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
  gpayUpi: "+919876543210",
  name: "Aanya Shah",
  bio: "Strength training and product films.",
  city: "Mumbai",
  niche: "Fitness",
  socialPlatforms: ["Instagram"],
  socialLinks: { instagram: "https://instagram.com/aanya" },
  followerCounts: { Instagram: 10000 },
  engagementRate: 4.2,
  pricing: 15000,
};

function futureCampaign() {
  return {
    title: "Public campaign",
    productName: "Band Set",
    productDetails: "Resistance bands",
    description: "Show a workout with the bands.",
    campaignType: "PUBLIC" as const,
    niche: "Fitness",
    platform: "Instagram",
    estimatedPrice: 25000,
    creatorSlots: 1,
    startDate: "2099-01-01",
    endDate: "2099-01-02",
    deliverables: "1 reel",
    requirements: "Include the product.",
    publish: true,
  };
}

async function registerTestUser(email: string, role: "BRAND" | "CREATOR") {
  phoneSeq += 1;
  const agent = request.agent(app);
  const response = await agent.post("/api/auth/register").send({
    email,
    phone: String(phoneSeq),
    password: "Password123!",
    role,
  });
  // Phase 2B Task 3: assert registration success and required fields before
  // proceeding.  A missing user object or id causes a clear test failure here
  // rather than a confusing 401 / undefined-property error later in the test.
  expect(response.status).toBe(201);
  expect(response.body.user, "registration response must include a user object").toBeDefined();
  expect(response.body.user.id, "registered user must have an id").toBeTruthy();
  return { agent, user: response.body.user as { id: string; email: string; role: string } };
}

describe("Supabase Storage & Security Layer", () => {
  describe("Express trust proxy configuration", () => {
    it("has trust proxy configured to 1 for reverse proxy deployments", () => {
      expect(app.get("trust proxy")).toBe(1);
    });
  });

  describe("Magic byte signature detection", () => {
    it("detects valid PNG signature", () => {
      const detected = detectFileSignature(validPngBuffer);
      expect(detected).toEqual({ mime: "image/png", ext: "png" });
    });

    it("detects valid JPEG signature", () => {
      const detected = detectFileSignature(validJpegBuffer);
      expect(detected).toEqual({ mime: "image/jpeg", ext: "jpg" });
    });

    it("detects valid PDF signature", () => {
      const detected = detectFileSignature(validPdfBuffer);
      expect(detected).toEqual({ mime: "application/pdf", ext: "pdf" });
    });

    it("rejects spoofed HTML or script files", () => {
      const detected = detectFileSignature(spoofedHtmlBuffer);
      expect(detected).toBeNull();
    });

    it("rejects executable binaries", () => {
      const detected = detectFileSignature(spoofedExecutableBuffer);
      expect(detected).toBeNull();
    });

    it("rejects empty or corrupt buffers", () => {
      expect(detectFileSignature(Buffer.alloc(0))).toBeNull();
      expect(detectFileSignature(Buffer.from([0x00, 0x01]))).toBeNull();
    });
  });

  describe("Key sanitization and path traversal prevention", () => {
    it("allows valid relative POSIX keys", () => {
      expect(sanitizeKey("profiles/user123/avatar.png")).toBe("profiles/user123/avatar.png");
      expect(sanitizeKey("agreements/cmw123/agreement.pdf")).toBe("agreements/cmw123/agreement.pdf");
      expect(sanitizeKey("submissions/collab-456/1700000000-abc.mp4")).toBe("submissions/collab-456/1700000000-abc.mp4");
    });

    it("rejects path traversal attempts", () => {
      expect(() => sanitizeKey("../../etc/passwd")).toThrow("Invalid file path");
      expect(() => sanitizeKey("profiles/../../secret.txt")).toThrow("Invalid file path");
      expect(() => sanitizeKey("../uploads/test.png")).toThrow("Invalid file path");
    });

    it("rejects null bytes and illegal characters", () => {
      expect(() => sanitizeKey("profiles/user\0/avatar.png")).toThrow("Invalid file path");
      expect(() => sanitizeKey("profiles/user;rm -rf/avatar.png")).toThrow("Invalid characters in file path");
    });
  });

  describe("Local / Storage Fallback read and write operations", () => {
    it("writes and reads an upload safely preserving buffer integrity", async () => {
      const key = trackTestUpload(`profiles/test-user-${Date.now()}/avatar.png`);
      const savedKey = await writeUpload(key, validPngBuffer, "image/png");
      expect(savedKey).toBe(key);

      const file = await readUpload(key);
      expect(file).not.toBeNull();
      expect(file!.data).toEqual(validPngBuffer);
      expect(file!.contentType).toBe("image/png");
    });

    it("throws error in production when Supabase Storage is not configured instead of silently writing to local disk", async () => {
      const origIsProduction = config.isProduction;
      const origUrl = config.supabaseUrl;
      const origKey = config.supabaseServiceRoleKey;
      try {
        config.isProduction = true;
        config.supabaseUrl = "";
        config.supabaseServiceRoleKey = "";
        resetSupabaseStorageClient();

        await expect(
          writeUpload(`profiles/prod-test-${Date.now()}/avatar.png`, validPngBuffer, "image/png"),
        ).rejects.toThrow(/Supabase Storage is not configured in production/i);
      } finally {
        config.isProduction = origIsProduction;
        config.supabaseUrl = origUrl;
        config.supabaseServiceRoleKey = origKey;
        resetSupabaseStorageClient();
      }
    });
  });

  describe("File upload endpoints & magic byte enforcement", () => {
    it("rejects avatar upload when file is spoofed (HTML disguised as PNG)", async () => {
      const { agent } = await registerTestUser("creator-spoof@example.com", "CREATOR");
      await agent.put("/api/creator/profile").send(creatorProfile);

      const res = await agent
        .post("/api/creator/avatar")
        .attach("file", spoofedHtmlBuffer, { filename: "avatar.png", contentType: "image/png" });

      // Track immediately before any assertions execute:
      if (res.body?.profile?.profileImage) {
        trackTestUpload(res.body.profile.profileImage);
      }

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/valid JPG, PNG, or WebP/i);
    });

    it("accepts authentic PNG avatar upload and persists key", async () => {
      const { agent } = await registerTestUser("creator-valid@example.com", "CREATOR");
      await agent.put("/api/creator/profile").send(creatorProfile);

      const res = await agent
        .post("/api/creator/avatar")
        .attach("file", validPngBuffer, { filename: "avatar.png", contentType: "image/png" });

      // Track immediately before any assertions execute:
      if (res.body?.profile?.profileImage) {
        trackTestUpload(res.body.profile.profileImage);
      }

      expect(res.status).toBe(200);
      expect(res.body.profile.profileImage).toMatch(/^profiles\/[a-zA-Z0-9_\-]+\/avatar\.png$/);

      // Verify it can be retrieved via GET /api/files/*
      const fileRes = await agent.get(`/api/files/${res.body.profile.profileImage}`);
      expect(fileRes.status).toBe(200);
      expect(fileRes.headers["content-type"]).toBe("image/png");
      expect(fileRes.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("handles Multer file limit errors gracefully with a 400 response", async () => {
      const { agent } = await registerTestUser("creator-large@example.com", "CREATOR");
      await agent.put("/api/creator/profile").send(creatorProfile);

      // Oversized buffer > 5MB limit
      const oversizedBuffer = Buffer.alloc(6 * 1024 * 1024);
      const res = await agent
        .post("/api/creator/avatar")
        .attach("file", oversizedBuffer, { filename: "oversized.png", contentType: "image/png" });

      // Track immediately before any assertions execute:
      if (res.body?.profile?.profileImage) {
        trackTestUpload(res.body.profile.profileImage);
      }

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/File too large/i);
    });
  });

  describe("Privacy & Cross-Tenant Access Controls", () => {
    it("prevents an unauthorized creator from accessing another creator's agreement PDF", async () => {
      // 1. Create Brand
      const { agent: brandAgent } = await registerTestUser("brand-agreement@example.com", "BRAND");
      await brandAgent.put("/api/brand/profile").send(brandProfile);

      // 2. Create Creator A
      const { agent: creatorA } = await registerTestUser("creator-a@example.com", "CREATOR");
      await creatorA.put("/api/creator/profile").send(creatorProfile);

      // 3. Create Creator B (Attacker / Unauthorized user)
      const { agent: creatorB } = await registerTestUser("creator-b@example.com", "CREATOR");
      await creatorB.put("/api/creator/profile").send(creatorProfile);

      // 4. Brand creates a campaign and accepts Creator A
      const campaignRes = await brandAgent.post("/api/campaigns").send(futureCampaign());
      expect(campaignRes.status).toBe(201);
      const campaignId = campaignRes.body.campaign.id;

      const appRes = await creatorA.post(`/api/campaigns/${campaignId}/apply`).send({ message: "Apply" });
      await brandAgent.put(`/api/applications/${appRes.body.application.id}`).send({ status: "ACCEPTED" });

      const creatorARow = await prisma.creatorProfile.findFirst({
        where: { user: { email: "creator-a@example.com" } },
      });

      const agreementRes = await brandAgent.post("/api/agreements").send({
        campaignId,
        creatorId: creatorARow!.id,
        initialPayment: 10000,
        deliverables: "1 reel",
        contentRequirements: "Requirements",
      });

      const agreementId = agreementRes.body?.agreement?.id;
      const pdfKey = agreementRes.body?.agreement?.pdfKey;
      // Track immediately before assertions:
      if (pdfKey) {
        trackTestUpload(pdfKey);
      }
      expect(pdfKey).toBeDefined();

      // Creator A can read the PDF
      const allowedPdfRes = await creatorA.get(`/api/files/${pdfKey}`);
      expect(allowedPdfRes.status).toBe(200);
      expect(allowedPdfRes.headers["content-type"]).toBe("application/pdf");

      // Creator B (unauthorized) MUST be blocked
      const blockedPdfRes = await creatorB.get(`/api/files/${pdfKey}`);
      expect(blockedPdfRes.status).toBe(404);

      // Creator B trying /api/agreements/:id/pdf MUST also be blocked
      const blockedDirectRes = await creatorB.get(`/api/agreements/${agreementId}/pdf`);
      expect(blockedDirectRes.status).toBe(404);
    });

    it("rejects path traversal attempts on GET /api/files/*", async () => {
      const { agent } = await registerTestUser("user-traversal@example.com", "CREATOR");
      const res = await agent.get("/api/files/..%2f..%2fpackage.json");
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid file path/i);
    });
  });
});
