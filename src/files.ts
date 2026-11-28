import fs from "node:fs";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import PDFDocument from "pdfkit";
import { config } from "./config.js";

export type AgreementPdfData = {
  companyName: string;
  companyInfo: string;
  productName: string;
  productDetails: string;
  creatorName: string;
  campaignName: string;
  startDate: string;
  endDate: string;
  deliverables: string;
  platform: string;
  contentRequirements: string;
  initialPayment: string;
  performanceTerms?: string;
  additionalConditions: string;
  performanceTiers?: Array<{ views: number; amount: number; label?: string }>;
  brandSignatureName?: string | null;
  creatorSignatureName?: string | null;
  creatorSignedAt?: string | null;
  brandSignedAt?: string | null;
};

export function renderAgreementPdf(data: AgreementPdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: "A4", bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const margin = 50;
    const pageWidth = doc.page.width - margin * 2;
    const pageBottom = doc.page.height - 52;
    const primaryColor = "#111111";
    const bodyColor = "#262626";
    const mutedColor = "#595959";
    const subtleColor = "#737373";
    const lineLight = "#d4d4d8";
    const lineDark = "#111111";
    const cardBg = "#fafafa";
    const verifiedGreen = "#15803d";

    const cleanText = (str?: string | null) =>
      str ? str.replaceAll("₹", "Rs. ").replaceAll("\r\n", "\n").trim() : "";

    const isBlankValue = (val: string) =>
      !val || val === "None" || val === "Not applicable";

    const ensureSpace = (neededHeight: number) => {
      if (doc.y + neededHeight > pageBottom) {
        doc.addPage();
        doc.x = margin;
        doc.y = margin;
      }
    };

    const drawCheckIcon = (x: number, y: number, color: string) => {
      doc.save();
      doc.strokeColor(color).lineWidth(1.3);
      doc.circle(x + 4.5, y + 4.5, 4.5).stroke();
      doc
        .moveTo(x + 2.3, y + 4.6)
        .lineTo(x + 3.9, y + 6.2)
        .lineTo(x + 6.8, y + 3.0)
        .stroke();
      doc.restore();
    };

    const drawPendingIcon = (x: number, y: number, color: string) => {
      doc.save();
      doc.strokeColor(color).lineWidth(1.1);
      doc.circle(x + 4.5, y + 4.5, 4.0).stroke();
      doc.restore();
    };

    // --- 0. Document Header (Two-Column Layout, Zero Overlap) ---
    const headerTop = 40;
    const headerGutter = 18;
    const metaWidth = 195;
    const titleWidth = pageWidth - metaWidth - headerGutter;
    const metaX = margin + titleWidth + headerGutter;

    const titleText = "ChooseYourCreator";
    const subtitleText = "CREATOR COLLABORATION & INFLUENCER MARKETING AGREEMENT";

    doc.font("Helvetica-Bold").fontSize(20);
    const titleHeight = doc.heightOfString(titleText, {
      width: titleWidth,
      characterSpacing: 0.6,
    });

    doc.font("Helvetica-Bold").fontSize(8);
    const subtitleHeight = doc.heightOfString(subtitleText, {
      width: titleWidth,
      characterSpacing: 0.5,
      lineGap: 1.5,
    });

    const issueDateText = `Issue Date: ${cleanText(data.brandSignedAt) || cleanText(data.startDate) || "Recorded"}`;
    const expiryDateText = `Campaign Expiry: ${cleanText(data.endDate) || "Not specified"}`;
    const commissionText = "Platform Commission: 0% (Escrow)";

    doc.font("Helvetica").fontSize(8);
    const metaLine1H = doc.heightOfString(issueDateText, { width: metaWidth });
    const metaLine2H = doc.heightOfString(expiryDateText, { width: metaWidth });
    const metaLine3H = doc.heightOfString(commissionText, { width: metaWidth });
    const metaGap = 3;
    const metaTotalHeight = metaLine1H + metaLine2H + metaLine3H + metaGap * 2;

    const leftTotalHeight = titleHeight + 4 + subtitleHeight;
    const headerBottom = headerTop + Math.max(leftTotalHeight, metaTotalHeight) + 10;

    // Render Left Column
    doc
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .fontSize(20)
      .text(titleText, margin, headerTop, {
        width: titleWidth,
        characterSpacing: 0.6,
      });

    doc
      .fillColor(mutedColor)
      .font("Helvetica-Bold")
      .fontSize(8)
      .text(subtitleText, margin, headerTop + titleHeight + 4, {
        width: titleWidth,
        characterSpacing: 0.5,
        lineGap: 1.5,
      });

    // Render Right Column
    let metaY = headerTop + 2;
    doc.fillColor(mutedColor).font("Helvetica").fontSize(8);
    doc.text(issueDateText, metaX, metaY, { width: metaWidth, align: "right" });
    metaY += metaLine1H + metaGap;
    doc.text(expiryDateText, metaX, metaY, { width: metaWidth, align: "right" });
    metaY += metaLine2H + metaGap;
    doc
      .font("Helvetica-Bold")
      .fillColor(primaryColor)
      .text(commissionText, metaX, metaY, { width: metaWidth, align: "right" });

    // Header Divider
    doc
      .strokeColor(lineDark)
      .lineWidth(1.25)
      .moveTo(margin, headerBottom)
      .lineTo(margin + pageWidth, headerBottom)
      .stroke();
    doc
      .strokeColor(lineLight)
      .lineWidth(0.5)
      .moveTo(margin, headerBottom + 3)
      .lineTo(margin + pageWidth, headerBottom + 3)
      .stroke();

    doc.x = margin;
    doc.y = headerBottom + 12;

    // Helper: Section header (kept together with following content)
    const addSectionHeader = (
      numberStr: string,
      titleStr: string,
      minFollowingHeight = 40
    ) => {
      ensureSpace(26 + minFollowingHeight);
      const curY = doc.y;
      doc
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .fontSize(10)
        .text(`${numberStr}. ${titleStr.toUpperCase()}`, margin, curY, {
          width: pageWidth,
          characterSpacing: 0.6,
        });
      const ruleY = doc.y + 2;
      doc
        .strokeColor(lineLight)
        .lineWidth(0.75)
        .moveTo(margin, ruleY)
        .lineTo(margin + pageWidth, ruleY)
        .stroke();
      doc.x = margin;
      doc.y = ruleY + 8;
    };

    // Helper: Field row with clean label/value hierarchy and natural wrapping
    const addField = (
      label: string,
      value: string | null | undefined,
      optional = false
    ) => {
      const val = cleanText(value);
      const blank = isBlankValue(val);

      ensureSpace(30);

      doc
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .text(label, margin, doc.y, { width: pageWidth });

      doc.y += 2;

      if (!blank) {
        doc
          .fillColor(bodyColor)
          .font("Helvetica")
          .fontSize(9.5)
          .text(val, margin, doc.y, {
            width: pageWidth,
            align: "left",
            lineGap: 1.8,
          });
      } else {
        const fallbackText = optional
          ? "Not specified (optional — left blank by mutual agreement)"
          : "Not specified";
        doc
          .fillColor(subtleColor)
          .font("Helvetica-Oblique")
          .fontSize(8.5)
          .text(fallbackText, margin, doc.y, { width: pageWidth });
      }

      doc.x = margin;
      doc.y += 8;
    };

    // --- Section 1: The Contracting Parties ---
    const colGutter = 16;
    const partyColWidth = (pageWidth - colGutter) / 2;
    const partyPadX = 12;
    const partyPadY = 10;
    const partyInnerWidth = partyColWidth - partyPadX * 2;

    const brandName = cleanText(data.companyName) || "Brand Partner";
    const brandInfo = cleanText(data.companyInfo);
    const creatorName = cleanText(data.creatorName) || "Creator Partner";
    const platformName = cleanText(data.platform) || "Social Media";

    doc.font("Helvetica-Bold").fontSize(7.5);
    const partyHeaderH = doc.heightOfString("BRAND / SPONSOR", {
      width: partyInnerWidth,
    });

    doc.font("Helvetica-Bold").fontSize(9.5);
    const brandNameH = doc.heightOfString(brandName, { width: partyInnerWidth });
    const creatorNameH = doc.heightOfString(creatorName, { width: partyInnerWidth });

    doc.font("Helvetica").fontSize(8.5);
    const brandInfoText = brandInfo || "No additional brand details provided.";
    const brandInfoH = doc.heightOfString(brandInfoText, {
      width: partyInnerWidth,
      lineGap: 1.5,
    });
    const creatorPlatformText = `Primary Platform: ${platformName}`;
    const creatorPlatformH = doc.heightOfString(creatorPlatformText, {
      width: partyInnerWidth,
      lineGap: 1.5,
    });

    const leftPartyContentH = partyHeaderH + 4 + brandNameH + 4 + brandInfoH;
    const rightPartyContentH = partyHeaderH + 4 + creatorNameH + 4 + creatorPlatformH;
    const partyBoxH = Math.max(leftPartyContentH, rightPartyContentH) + partyPadY * 2;

    addSectionHeader("1", "The Contracting Parties", partyBoxH + 10);

    const partiesY = doc.y;
    const leftBoxX = margin;
    const rightBoxX = margin + partyColWidth + colGutter;

    // Draw equal-height party boxes
    doc.save();
    doc.fillColor(cardBg).rect(leftBoxX, partiesY, partyColWidth, partyBoxH).fill();
    doc.fillColor(cardBg).rect(rightBoxX, partiesY, partyColWidth, partyBoxH).fill();
    doc
      .strokeColor(lineLight)
      .lineWidth(0.75)
      .rect(leftBoxX, partiesY, partyColWidth, partyBoxH)
      .stroke();
    doc
      .strokeColor(lineLight)
      .lineWidth(0.75)
      .rect(rightBoxX, partiesY, partyColWidth, partyBoxH)
      .stroke();
    doc.restore();

    // Left Party: Brand / Sponsor
    let ly = partiesY + partyPadY;
    doc
      .fillColor(mutedColor)
      .font("Helvetica-Bold")
      .fontSize(7.5)
      .text("BRAND / SPONSOR", leftBoxX + partyPadX, ly, {
        width: partyInnerWidth,
        characterSpacing: 0.4,
      });
    ly += partyHeaderH + 4;
    doc
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .fontSize(9.5)
      .text(brandName, leftBoxX + partyPadX, ly, { width: partyInnerWidth });
    ly += brandNameH + 4;
    doc
      .fillColor(brandInfo ? bodyColor : subtleColor)
      .font(brandInfo ? "Helvetica" : "Helvetica-Oblique")
      .fontSize(8.5)
      .text(brandInfoText, leftBoxX + partyPadX, ly, {
        width: partyInnerWidth,
        lineGap: 1.5,
      });

    // Right Party: Creator / Talent
    let ry = partiesY + partyPadY;
    doc
      .fillColor(mutedColor)
      .font("Helvetica-Bold")
      .fontSize(7.5)
      .text("CREATOR / TALENT", rightBoxX + partyPadX, ry, {
        width: partyInnerWidth,
        characterSpacing: 0.4,
      });
    ry += partyHeaderH + 4;
    doc
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .fontSize(9.5)
      .text(creatorName, rightBoxX + partyPadX, ry, { width: partyInnerWidth });
    ry += creatorNameH + 4;
    doc
      .fillColor(bodyColor)
      .font("Helvetica")
      .fontSize(8.5)
      .text(creatorPlatformText, rightBoxX + partyPadX, ry, {
        width: partyInnerWidth,
        lineGap: 1.5,
      });

    doc.x = margin;
    doc.y = partiesY + partyBoxH + 14;

    // --- Section 2: Campaign Scope & Validity Timeline ---
    addSectionHeader("2", "Campaign Scope & Validity Timeline");

    addField("Campaign Title", data.campaignName);
    addField("Promoted Product / Service", data.productName);
    addField("Product Specifications & Details (Optional)", data.productDetails, true);

    // Campaign Validity & Expiry Timeline
    ensureSpace(44);
    const sDate = cleanText(data.startDate) || "Agreement Date";
    const eDate = cleanText(data.endDate) || "End Date";
    doc
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .text("Campaign Validity & Expiry Timeline", margin, doc.y, {
        width: pageWidth,
      });
    doc.y += 3;
    doc
      .fillColor(bodyColor)
      .font("Helvetica")
      .fontSize(9.5)
      .text(
        `Effective Start Date: ${sDate}   |   Campaign Valid End Date (Expiry): ${eDate}`,
        margin,
        doc.y,
        { width: pageWidth, lineGap: 2 }
      );
    doc.y += 3;
    doc
      .fillColor(mutedColor)
      .font("Helvetica-Oblique")
      .fontSize(8)
      .text(
        "Note: Campaign and collaboration will automatically reach EXPIRED status once the valid end date passes.",
        margin,
        doc.y,
        { width: pageWidth, lineGap: 1.5 }
      );
    doc.x = margin;
    doc.y += 12;

    // --- Section 3: Deliverables & Content Specifications ---
    addSectionHeader("3", "Deliverables & Content Specifications");
    addField("Agreed Deliverables", data.deliverables);
    addField("Content Guidelines & Requirements", data.contentRequirements);

    // --- Section 4: Compensation & Escrow Terms ---
    addSectionHeader("4", "Compensation & Escrow Terms", 60);

    ensureSpace(58);
    doc
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .fontSize(9)
      .text("Initial Payment (Secured in Escrow Holding)", margin, doc.y, {
        width: pageWidth,
      });
    doc.y += 4;
    doc
      .fillColor(bodyColor)
      .font("Helvetica-Bold")
      .fontSize(9.5)
      .text(
        `Agreed Amount: ${cleanText(data.initialPayment) || "To be specified"}`,
        margin,
        doc.y,
        { width: pageWidth }
      );
    doc.y += 4;
    doc
      .fillColor(mutedColor)
      .font("Helvetica-Oblique")
      .fontSize(8)
      .text(
        "Terms: Deposited by the brand into secure ChooseYourCreator escrow prior to work commencement. 0% platform fee deducted. Released to creator upon brand approval of final deliverable.",
        margin,
        doc.y,
        { width: pageWidth, lineGap: 1.8 }
      );
    doc.x = margin;
    doc.y += 12;

    // --- Section 5: Additional Terms, Usage Rights & Exclusivity (Optional) ---
    addSectionHeader("5", "Additional Terms, Usage Rights & Exclusivity (Optional)");
    addField("Special Conditions / Usage Rights", data.additionalConditions, true);

    // --- Section 6: Digital Signatures & Execution ---
    const sigGutter = 16;
    const sigBoxWidth = (pageWidth - sigGutter) / 2;
    const sigPadX = 12;
    const sigPadY = 11;
    const sigInnerWidth = sigBoxWidth - sigPadX * 2;

    const brandAuthName =
      cleanText(data.brandSignatureName) ||
      cleanText(data.companyName) ||
      "Brand Sponsor";
    const brandIssueDate =
      cleanText(data.brandSignedAt) || cleanText(data.startDate) || "Recorded";

    const creatorSigned = Boolean(
      cleanText(data.creatorSignatureName) && cleanText(data.creatorSignedAt)
    );
    const creatorSignerText = creatorSigned
      ? `Signer: ${cleanText(data.creatorSignatureName)}`
      : "Signer: Pending signature";
    const creatorDateText = creatorSigned
      ? `Signed Date: ${cleanText(data.creatorSignedAt)}`
      : "Signed Date: Pending";
    const creatorStatusText = creatorSigned
      ? "Digitally Signed & Binding"
      : "Awaiting Creator Digital Signature";

    const brandAuthLine = `Authorized by: ${brandAuthName}`;
    const brandDateLine = `Issue Date: ${brandIssueDate}`;
    const brandStatusText = "Digitally Issued via ChooseYourCreator";

    doc.font("Helvetica-Bold").fontSize(8);
    const sigHeaderH = doc.heightOfString("ISSUED & AUTHORIZED BY BRAND", {
      width: sigInnerWidth,
    });

    doc.font("Helvetica").fontSize(8.5);
    const bLine1H = doc.heightOfString(brandAuthLine, {
      width: sigInnerWidth,
      lineGap: 1.5,
    });
    const bLine2H = doc.heightOfString(brandDateLine, {
      width: sigInnerWidth,
      lineGap: 1.5,
    });
    const cLine1H = doc.heightOfString(creatorSignerText, {
      width: sigInnerWidth,
      lineGap: 1.5,
    });
    const cLine2H = doc.heightOfString(creatorDateText, {
      width: sigInnerWidth,
      lineGap: 1.5,
    });

    doc.font("Helvetica-Bold").fontSize(8);
    const bStatusH = doc.heightOfString(brandStatusText, {
      width: sigInnerWidth - 14,
    });
    const cStatusH = doc.heightOfString(creatorStatusText, {
      width: sigInnerWidth - 14,
    });

    const leftSigContentH = sigHeaderH + 6 + bLine1H + 4 + bLine2H + 10 + bStatusH;
    const rightSigContentH = sigHeaderH + 6 + cLine1H + 4 + cLine2H + 10 + cStatusH;
    const sigBoxHeight = Math.max(
      86,
      Math.max(leftSigContentH, rightSigContentH) + sigPadY * 2
    );

    // Keep Section 6 header, both signature boxes, and closing legal note together
    addSectionHeader("6", "Digital Signatures & Execution", sigBoxHeight + 48);

    const sigY = doc.y;
    const leftSigX = margin;
    const rightSigX = margin + sigBoxWidth + sigGutter;

    // Draw equal-height signature boxes
    doc.save();
    doc.fillColor(cardBg).rect(leftSigX, sigY, sigBoxWidth, sigBoxHeight).fill();
    doc.fillColor(cardBg).rect(rightSigX, sigY, sigBoxWidth, sigBoxHeight).fill();
    doc
      .strokeColor(lineLight)
      .lineWidth(0.75)
      .rect(leftSigX, sigY, sigBoxWidth, sigBoxHeight)
      .stroke();
    doc
      .strokeColor(lineLight)
      .lineWidth(0.75)
      .rect(rightSigX, sigY, sigBoxWidth, sigBoxHeight)
      .stroke();
    doc.restore();

    // Left Box: Brand Signature
    let bsY = sigY + sigPadY;
    doc
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .fontSize(8)
      .text("ISSUED & AUTHORIZED BY BRAND", leftSigX + sigPadX, bsY, {
        width: sigInnerWidth,
        characterSpacing: 0.3,
      });
    bsY += sigHeaderH + 6;
    doc
      .fillColor(bodyColor)
      .font("Helvetica")
      .fontSize(8.5)
      .text(brandAuthLine, leftSigX + sigPadX, bsY, {
        width: sigInnerWidth,
        lineGap: 1.5,
      });
    bsY += bLine1H + 4;
    doc.text(brandDateLine, leftSigX + sigPadX, bsY, {
      width: sigInnerWidth,
      lineGap: 1.5,
    });

    const bStatusY = sigY + sigBoxHeight - sigPadY - bStatusH;
    drawCheckIcon(leftSigX + sigPadX, bStatusY, verifiedGreen);
    doc
      .fillColor(verifiedGreen)
      .font("Helvetica-Bold")
      .fontSize(8)
      .text(brandStatusText, leftSigX + sigPadX + 14, bStatusY, {
        width: sigInnerWidth - 14,
      });

    // Right Box: Creator Signature
    let csY = sigY + sigPadY;
    doc
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .fontSize(8)
      .text("ACCEPTED & SIGNED BY CREATOR", rightSigX + sigPadX, csY, {
        width: sigInnerWidth,
        characterSpacing: 0.3,
      });
    csY += sigHeaderH + 6;
    doc
      .fillColor(creatorSigned ? bodyColor : subtleColor)
      .font(creatorSigned ? "Helvetica" : "Helvetica-Oblique")
      .fontSize(8.5)
      .text(creatorSignerText, rightSigX + sigPadX, csY, {
        width: sigInnerWidth,
        lineGap: 1.5,
      });
    csY += cLine1H + 4;
    doc.text(creatorDateText, rightSigX + sigPadX, csY, {
      width: sigInnerWidth,
      lineGap: 1.5,
    });

    const cStatusY = sigY + sigBoxHeight - sigPadY - cStatusH;
    if (creatorSigned) {
      drawCheckIcon(rightSigX + sigPadX, cStatusY, verifiedGreen);
      doc
        .fillColor(verifiedGreen)
        .font("Helvetica-Bold")
        .fontSize(8)
        .text(creatorStatusText, rightSigX + sigPadX + 14, cStatusY, {
          width: sigInnerWidth - 14,
        });
    } else {
      drawPendingIcon(rightSigX + sigPadX, cStatusY, mutedColor);
      doc
        .fillColor(mutedColor)
        .font("Helvetica-Oblique")
        .fontSize(8)
        .text(creatorStatusText, rightSigX + sigPadX + 14, cStatusY, {
          width: sigInnerWidth - 14,
        });
    }

    doc.x = margin;
    doc.y = sigY + sigBoxHeight + 14;

    // Closing Escrow & Platform Note
    doc
      .strokeColor(lineLight)
      .lineWidth(0.5)
      .moveTo(margin, doc.y)
      .lineTo(margin + pageWidth, doc.y)
      .stroke();
    doc.y += 8;
    doc
      .fontSize(7.5)
      .fillColor(mutedColor)
      .font("Helvetica")
      .text(
        "ChooseYourCreator operates as a zero-commission collaboration marketplace. Initial escrow payments are held securely and released upon deliverable approval with 0% platform commission.",
        margin,
        doc.y,
        { align: "center", width: pageWidth, lineGap: 1.5 }
      );

    // Page Footer on Every Page
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const prevBottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const footerY = doc.page.height - 32;
      doc
        .strokeColor(lineLight)
        .lineWidth(0.5)
        .moveTo(margin, footerY - 6)
        .lineTo(margin + pageWidth, footerY - 6)
        .stroke();
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor(subtleColor)
        .text(
          "ChooseYourCreator — Creator Collaboration & Influencer Marketing Agreement",
          margin,
          footerY,
          { width: pageWidth - 80, lineBreak: false }
        );
      doc.text(`Page ${i + 1} of ${range.count}`, margin + pageWidth - 80, footerY, {
        width: 80,
        align: "right",
        lineBreak: false,
      });
      doc.page.margins.bottom = prevBottomMargin;
    }

    doc.end();
  });
}

let cachedStorageClient: SupabaseClient | null = null;
let allowLiveStorageInTest = false;

/** Reset the cached Supabase Storage client. */
export function resetSupabaseStorageClient(): void {
  cachedStorageClient = null;
}

/**
 * Explicit opt-in for intentional live-storage integration tests.
 * Normal automated tests NEVER enable this.
 */
export function setAllowLiveStorageInTest(enabled: boolean): void {
  allowLiveStorageInTest = enabled;
  cachedStorageClient = null;
}

export const APPROVED_STAGING_STORAGE_HOST = "mgabrcunayvbrbekuaxg.supabase.co";

/**
 * Check whether live Supabase Storage is permitted in the current runtime context.
 * In normal automated tests (NODE_ENV === "test"), live Supabase Storage is strictly
 * disabled by default to prevent outbound HTTPS requests.
 * An intentional test requires explicit programmatic opt-in AND an environment flag,
 * and structurally validates that the target URL uses HTTPS and matches ONLY the exact
 * approved staging host: "mgabrcunayvbrbekuaxg.supabase.co".
 */
export function isLiveStorageAllowed(): boolean {
  if (process.env.NODE_ENV !== "test") {
    // Normal production/development runtime
    return true;
  }
  // Automated test mode: strictly disabled by default
  const hasOptIn = allowLiveStorageInTest && process.env.ALLOW_LIVE_STORAGE_TEST === "true";
  if (!hasOptIn) {
    return false;
  }

  // Structural URL validation: strictly require HTTPS and the exact approved staging hostname
  try {
    const rawUrl = config.supabaseUrl?.trim() ?? "";
    if (!rawUrl) {
      return false;
    }
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") {
      console.error("[Storage] Live storage test URL must use https: protocol");
      return false;
    }
    // Reject any hostname other than the exact approved staging project host
    if (parsed.hostname.toLowerCase() !== APPROVED_STAGING_STORAGE_HOST) {
      console.error(
        `[Storage] Live storage test attempted against unapproved host '${parsed.hostname}'. ` +
        `Only '${APPROVED_STAGING_STORAGE_HOST}' is permitted.`
      );
      return false;
    }
    return true;
  } catch {
    console.error("[Storage] Malformed Supabase URL provided for live storage test.");
    return false;
  }
}

export function getSupabaseStorageClient(): SupabaseClient | null {
  // In normal automated tests, never initialize or return a live Supabase client
  if (!isLiveStorageAllowed()) {
    return null;
  }
  if (cachedStorageClient) return cachedStorageClient;
  if (!config.supabaseUrl || !config.supabaseServiceRoleKey) return null;
  cachedStorageClient = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return cachedStorageClient;
}

export const MIME_TYPES_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

/** Detect file MIME type and safe canonical extension from buffer magic bytes. */
export function detectFileSignature(buffer: Buffer): { mime: string; ext: string } | null {
  if (!buffer || buffer.length < 4) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }

  // GIF: GIF87a or GIF89a
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return { mime: "image/gif", ext: "gif" };
  }

  // WebP: RIFF .... WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }

  // PDF: %PDF (0x25 0x50 0x44 0x46)
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46
  ) {
    return { mime: "application/pdf", ext: "pdf" };
  }

  // WebM / EBML: 1A 45 DF A3
  if (
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return { mime: "video/webm", ext: "webm" };
  }

  // MP4 / QuickTime (MOV) / ISO Base Media: ftyp box at offset 4
  if (
    buffer.length >= 12 &&
    buffer[4] === 0x66 &&
    buffer[5] === 0x74 &&
    buffer[6] === 0x79 &&
    buffer[7] === 0x70
  ) {
    const brand = buffer.toString("utf8", 8, 12).toLowerCase();
    if (brand.startsWith("qt")) {
      return { mime: "video/quicktime", ext: "mov" };
    }
    return { mime: "video/mp4", ext: "mp4" };
  }

  // QuickTime alternate containers: "moov" or "wide" or "skip" at offset 4
  if (
    buffer.length >= 8 &&
    ((buffer[4] === 0x6d && buffer[5] === 0x6f && buffer[6] === 0x6f && buffer[7] === 0x76) ||
      (buffer[4] === 0x77 && buffer[5] === 0x69 && buffer[6] === 0x64 && buffer[7] === 0x65))
  ) {
    return { mime: "video/quicktime", ext: "mov" };
  }

  return null;
}

/** Sanitize relative upload key and prevent path traversal. */
export function sanitizeKey(key: string): string {
  if (!key || typeof key !== "string") {
    throw new Error("Invalid file path");
  }
  // Remove null bytes
  if (key.includes("\0")) {
    throw new Error("Invalid file path");
  }
  // Normalize POSIX path
  const normalized = path.posix.normalize(key).replace(/^\/+/, "");
  if (!normalized || normalized.startsWith("..") || normalized.includes("/../") || path.isAbsolute(normalized)) {
    throw new Error("Invalid file path");
  }
  // Whitelist safe characters
  if (!/^[a-zA-Z0-9_\-\./]+$/.test(normalized)) {
    throw new Error("Invalid characters in file path");
  }
  return normalized;
}

export function safeUploadPath(key: string): string {
  const clean = sanitizeKey(key);
  const root = path.resolve(config.uploadsDir);
  const full = path.resolve(root, clean);
  const relative = path.relative(root, full);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Invalid file path");
  }
  return full;
}

export async function writeUpload(key: string, body: Buffer, contentType?: string): Promise<string> {
  const cleanKey = sanitizeKey(key);
  const client = getSupabaseStorageClient();
  const ext = path.extname(cleanKey).toLowerCase();
  const detected = detectFileSignature(body);
  const mime = contentType || detected?.mime || MIME_TYPES_BY_EXT[ext] || "application/octet-stream";

  if (client) {
    const { error } = await client.storage.from(config.supabaseStorageBucket).upload(cleanKey, body, {
      contentType: mime,
      upsert: true,
    });
    if (error) {
      console.error(
        `[Storage] Supabase Storage upload failed for key="${cleanKey}" in bucket="${config.supabaseStorageBucket}": ${error.message}`,
        {
          status: (error as any).status || (error as any).statusCode,
          name: error.name,
        },
      );
      throw new Error(`Failed to upload to Supabase Storage: ${error.message}`);
    }
    return cleanKey;
  }

  // Ensure production does not silently fall back to local disk
  if (config.isProduction) {
    console.error(`[Storage] Cannot upload "${cleanKey}": Supabase Storage client is not configured in production.`);
    throw new Error("Supabase Storage is not configured in production");
  }

  // Fallback to local filesystem only in development / test environments
  const full = safeUploadPath(cleanKey);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, body);
  return cleanKey;
}

export async function deleteUpload(key: string): Promise<void> {
  const cleanKey = sanitizeKey(key);
  const client = getSupabaseStorageClient();
  if (client) {
    const { error } = await client.storage.from(config.supabaseStorageBucket).remove([cleanKey]);
    if (error) {
      console.warn(`[Storage] Supabase storage delete error for "${cleanKey}":`, error.message);
    }
  }
  // Also clean local copy if it exists
  const full = path.resolve(config.uploadsDir, cleanKey);
  if (fs.existsSync(full)) {
    try {
      await fs.promises.unlink(full);
    } catch {
      // ignore
    }
  }
}

export async function readUpload(
  key: string,
): Promise<{ data: Buffer; contentType: string } | null> {
  let cleanKey: string;
  try {
    cleanKey = sanitizeKey(key);
  } catch {
    return null;
  }

  const ext = path.extname(cleanKey).toLowerCase();
  const fallbackMime = MIME_TYPES_BY_EXT[ext] || "application/octet-stream";

  const client = getSupabaseStorageClient();
  if (client) {
    try {
      const { data, error } = await client.storage
        .from(config.supabaseStorageBucket)
        .download(cleanKey);
      if (error) {
        const isNotFound = (error as any).status === 404 || error.message?.toLowerCase().includes("not found");
        if (!isNotFound) {
          console.warn(`[Storage] Supabase storage download error for "${cleanKey}": ${error.message}`);
        }
      } else if (data) {
        const arrayBuf = await data.arrayBuffer();
        const buffer = Buffer.from(arrayBuf);
        return {
          data: buffer,
          contentType: data.type || fallbackMime,
        };
      }
    } catch (err) {
      console.warn(`[Storage] Supabase storage download exception for "${cleanKey}":`, err instanceof Error ? err.message : err);
    }
  }

  // Fallback: check local filesystem (for existing local uploads or during migration)
  const full = path.resolve(config.uploadsDir, cleanKey);
  if (fs.existsSync(full)) {
    try {
      const buffer = await fs.promises.readFile(full);
      const detected = detectFileSignature(buffer);
      return {
        data: buffer,
        contentType: detected?.mime || fallbackMime,
      };
    } catch {
      return null;
    }
  }

  return null;
}
