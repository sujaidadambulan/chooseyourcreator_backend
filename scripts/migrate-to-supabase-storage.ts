import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { config } from "../src/config.js";
import { prisma } from "../src/db.js";
import { detectFileSignature, MIME_TYPES_BY_EXT, sanitizeKey } from "../src/files.js";

interface MigrationOptions {
  dryRun: boolean;
  force: boolean;
  bucket: string;
}

function parseArgs(): MigrationOptions {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const force = args.includes("--force");
  const bucketArg = args.find((a) => a.startsWith("--bucket="));
  const bucket = bucketArg ? bucketArg.split("=")[1] : config.supabaseStorageBucket || "uploads";
  return { dryRun, force, bucket };
}

function walkDir(dir: string, baseDir: string = dir): string[] {
  const files: string[] = [];
  if (!fs.existsSync(dir)) return files;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkDir(fullPath, baseDir));
    } else if (entry.isFile()) {
      if (entry.name === ".gitkeep" || entry.name === ".DS_Store") continue;
      const rel = path.relative(baseDir, fullPath).replace(/\\/g, "/");
      files.push(rel);
    }
  }
  return files;
}

async function main() {
  const options = parseArgs();
  console.log("============================================================");
  console.log(" ChooseYourCreator: Supabase Storage Migration Tool");
  console.log("============================================================");
  console.log(`Bucket:            ${options.bucket} (private)`);
  console.log(`Dry Run:           ${options.dryRun ? "YES (no files will be uploaded)" : "NO"}`);
  console.log(`Force Overwrite:   ${options.force ? "YES" : "NO (skip existing)"}`);
  console.log(`Local Uploads Dir: ${config.uploadsDir}`);
  console.log("------------------------------------------------------------");

  if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
    console.error("ERROR: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in backend/.env");
    console.error("Please add your credentials to backend/.env and re-run.");
    process.exit(1);
  }

  const supabase = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Verify connection and bucket
  console.log("Connecting to Supabase Storage...");
  const { data: buckets, error: bucketListError } = await supabase.storage.listBuckets();
  if (bucketListError) {
    console.error(`Failed to connect to Supabase Storage: ${bucketListError.message}`);
    process.exit(1);
  }

  let bucket = buckets.find((b) => b.name === options.bucket);
  if (!bucket) {
    console.log(`Bucket '${options.bucket}' not found. Creating private bucket '${options.bucket}'...`);
    if (!options.dryRun) {
      const { error: createError } = await supabase.storage.createBucket(options.bucket, {
        public: false,
        fileSizeLimit: "52428800", // 50MB
      });
      if (createError) {
        console.error(`Failed to create bucket '${options.bucket}': ${createError.message}`);
        console.error("Please create the private bucket manually in Supabase Dashboard -> Storage.");
        process.exit(1);
      }
      console.log(`Private bucket '${options.bucket}' created successfully.`);
    } else {
      console.log(`[DRY-RUN] Would create private bucket '${options.bucket}'.`);
    }
  } else {
    console.log(`Bucket '${options.bucket}' verified.`);
  }

  // 1. Scan local disk files
  const localRelativeFiles = walkDir(config.uploadsDir);
  console.log(`Found ${localRelativeFiles.length} local file(s) in ${config.uploadsDir}`);

  let uploadedCount = 0;
  let skippedExistingCount = 0;
  let uploadErrorsCount = 0;

  for (const relKey of localRelativeFiles) {
    const cleanKey = sanitizeKey(relKey);
    const localPath = path.resolve(config.uploadsDir, cleanKey);
    const buffer = fs.readFileSync(localPath);
    const detected = detectFileSignature(buffer);
    const ext = path.extname(cleanKey).toLowerCase();
    const contentType = detected?.mime || MIME_TYPES_BY_EXT[ext] || "application/octet-stream";

    // Check if object exists in Supabase Storage
    let exists = false;
    try {
      const { data, error } = await supabase.storage.from(options.bucket).download(cleanKey);
      if (!error && data) {
        exists = true;
      }
    } catch {
      exists = false;
    }

    if (exists && !options.force) {
      console.log(`[SKIPPED] ${cleanKey} (already exists in Storage)`);
      skippedExistingCount++;
      continue;
    }

    if (options.dryRun) {
      console.log(`[DRY RUN] Would upload: ${cleanKey} (${buffer.length} bytes, ${contentType})`);
      uploadedCount++;
    } else {
      const { error: uploadError } = await supabase.storage.from(options.bucket).upload(cleanKey, buffer, {
        contentType,
        upsert: options.force,
      });
      if (uploadError) {
        console.error(`[ERROR] Failed to upload ${cleanKey}: ${uploadError.message}`);
        uploadErrorsCount++;
      } else {
        console.log(`[UPLOADED] ${cleanKey} (${buffer.length} bytes, ${contentType})`);
        uploadedCount++;
      }
    }
  }

  // 2. Audit Database Records
  console.log("\nAuditing database records for referenced file keys...");
  type DbRef = { source: string; id: string; field: string; key: string };
  const dbRefs: DbRef[] = [];

  try {
    const brandProfiles = await prisma.brandProfile.findMany({
      select: { id: true, companyLogo: true, bannerImage: true },
    });
    for (const bp of brandProfiles) {
      if (bp.companyLogo) dbRefs.push({ source: "BrandProfile", id: bp.id, field: "companyLogo", key: bp.companyLogo });
      if (bp.bannerImage) dbRefs.push({ source: "BrandProfile", id: bp.id, field: "bannerImage", key: bp.bannerImage });
    }

    const creatorProfiles = await prisma.creatorProfile.findMany({
      select: { id: true, profileImage: true, bannerImage: true },
    });
    for (const cp of creatorProfiles) {
      if (cp.profileImage) dbRefs.push({ source: "CreatorProfile", id: cp.id, field: "profileImage", key: cp.profileImage });
      if (cp.bannerImage) dbRefs.push({ source: "CreatorProfile", id: cp.id, field: "bannerImage", key: cp.bannerImage });
    }

    const agreements = await prisma.agreement.findMany({
      select: { id: true, pdfKey: true, signedPdfKey: true },
    });
    for (const ag of agreements) {
      if (ag.pdfKey) dbRefs.push({ source: "Agreement", id: ag.id, field: "pdfKey", key: ag.pdfKey });
      if (ag.signedPdfKey) dbRefs.push({ source: "Agreement", id: ag.id, field: "signedPdfKey", key: ag.signedPdfKey });
    }

    const messages = await prisma.message.findMany({
      where: { mediaKey: { not: null } },
      select: { id: true, mediaKey: true },
    });
    for (const msg of messages) {
      if (msg.mediaKey) dbRefs.push({ source: "Message", id: msg.id, field: "mediaKey", key: msg.mediaKey });
    }

    const submissions = await prisma.submission.findMany({
      where: { contentKey: { not: null } },
      select: { id: true, contentKey: true },
    });
    for (const sub of submissions) {
      if (sub.contentKey) dbRefs.push({ source: "Submission", id: sub.id, field: "contentKey", key: sub.contentKey });
    }
  } catch (dbErr) {
    console.warn("Could not query all database tables (db might be offline or using local postgres):", dbErr);
  }

  const missingFiles: DbRef[] = [];
  for (const ref of dbRefs) {
    const cleanKey = ref.key;
    const localExists = fs.existsSync(path.resolve(config.uploadsDir, cleanKey));
    let storageExists = false;
    try {
      const { data } = await supabase.storage.from(options.bucket).download(cleanKey);
      if (data) storageExists = true;
    } catch {
      storageExists = false;
    }

    if (!localExists && !storageExists) {
      missingFiles.push(ref);
    }
  }

  console.log("\n============================================================");
  console.log(" MIGRATION SUMMARY REPORT");
  console.log("============================================================");
  console.log(`Local Files Discovered:    ${localRelativeFiles.length}`);
  console.log(`Uploaded to Storage:       ${uploadedCount}`);
  console.log(`Already in Storage:        ${skippedExistingCount}`);
  console.log(`Upload Errors:             ${uploadErrorsCount}`);
  console.log(`Database Records Audited:  ${dbRefs.length}`);
  console.log(`Missing Files in DB:       ${missingFiles.length}`);
  console.log(`Local Files Kept on Disk:  ${localRelativeFiles.length} (NO local files deleted)`);
  console.log("------------------------------------------------------------");

  if (missingFiles.length > 0) {
    console.log("\nATTENTION - MISSING FILES REPORT (Referenced in DB but not on disk or storage):");
    console.table(missingFiles);
  } else {
    console.log("\nAll database referenced files exist on disk or in Supabase Storage! ✓");
  }

  console.log("============================================================\n");
}

main()
  .catch((err) => {
    console.error("Migration fatal error:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

