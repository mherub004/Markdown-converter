import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

// Load environment variables
dotenv.config();

const app = express();
const PORT = 3000;

// Uploaded files are capped at 8 MiB; base64 adds roughly 33% overhead.
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BASE64_CHARS = 4 * Math.ceil(MAX_FILE_BYTES / 3);
const ALLOWED_MIME_TYPES = new Set([
  "application/pdf", "image/png", "image/jpeg", "image/webp",
  "text/plain", "text/html", "text/markdown", "application/json", "text/csv",
]);
const CONVERSION_WINDOW_MS = 60_000;
const MAX_CONVERSIONS_PER_WINDOW = 20;
const conversionAttempts = new Map();

app.use(express.json({ limit: "12mb", strict: true }));

function limitConversions(req, res, next) {
  // Use the direct socket address; do not trust caller-controlled forwarding headers.
  const key = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let entry = conversionAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + CONVERSION_WINDOW_MS };
    conversionAttempts.set(key, entry);
  }
  if (entry.count >= MAX_CONVERSIONS_PER_WINDOW) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(429).json({ error: "Too many conversions. Try again in a minute." });
  }
  entry.count += 1;
  if (conversionAttempts.size > 10_000) {
    for (const [address, value] of conversionAttempts) {
      if (value.resetAt <= now) conversionAttempts.delete(address);
    }
  }
  return next();
}

// Initialize GoogleGenAI client (lazy load/fallback checked on call)
let aiClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is not configured. Please set it in Settings > Secrets.");
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

// API endpoint for converting documents
app.post("/api/convert", limitConversions, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({ error: "Invalid request body." });
    }
    const { fileName, fileType, fileData } = req.body;
    const options = req.body.options && typeof req.body.options === "object" && !Array.isArray(req.body.options)
      ? req.body.options
      : {};

    if (typeof fileData !== "string" || fileData.length === 0) {
      return res.status(400).json({ error: "No document data provided." });
    }
    if (fileData.length > MAX_BASE64_CHARS || fileData.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(fileData) ||
        Buffer.byteLength(fileData, "base64") > MAX_FILE_BYTES) {
      return res.status(413).json({ error: "Document must be a valid base64 file no larger than 8 MB." });
    }

    const safeFileName = typeof fileName === "string"
      ? path.basename(fileName).replace(/[\\x00-\\x1f\\x7f]/g, "").slice(0, 255)
      : "document";
    const extension = safeFileName.split(".").pop()?.toLowerCase() || "";
    const extensionTypes: Record<string, string> = {
      pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
      webp: "image/webp", txt: "text/plain", html: "text/html", htm: "text/html",
      md: "text/markdown", json: "application/json", csv: "text/csv",
    };
    const mimeType = extensionTypes[extension] || (typeof fileType === "string" ? fileType : "");
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      return res.status(415).json({ error: "Unsupported document type." });
    }

    const ai = getAiClient();

    // Accept only known formatting modes and bounded option values.
    const allowedStyles = new Set(["Standard Markdown", "Academic/Technical", "Executive Summary", "Raw OCR"]);
    const requestedStyle = typeof options.style === "string" ? options.style : "Standard Markdown";
    const style = allowedStyles.has(requestedStyle) ? requestedStyle : "Standard Markdown";
    const extractTables = options.extractTables !== false;
    const cleanSpelling = options.cleanSpelling === true;
    const codeBlocks = options.codeBlocks !== false;
    const language = typeof options.language === "string"
      ? options.language.replace(/[\\r\\n\\x00-\\x1f]/g, " ").slice(0, 60)
      : "Original Language";

    // Build the instruction based on user preferences
    let systemInstruction = 
      "You are a professional document-to-markdown converter. " +
      "Your sole mission is to ingest the provided document (which could be a PDF, image, text file, code file, or document) " +
      "and generate its content as clean, standard, highly readable, and beautifully structured Markdown (.md). " +
      "Do NOT wrap the outer output in markdown code blocks (e.g., ```markdown ... ```), just return the raw markdown content itself directly. " +
      "Follow these formatting rules:\n";

    if (style === "Academic/Technical") {
      systemInstruction += "- Format with professional heading hierarchies, clean paragraph spacing, and mathematical formulas in standard LaTeX block/inline formatting if applicable.\n";
    } else if (style === "Executive Summary") {
      systemInstruction += "- Analyze the document and convert it into a well-structured Executive Summary, highlighting key takeaways, action items, and conclusions in Markdown list and section formats.\n";
    } else if (style === "Raw OCR") {
      systemInstruction += "- Extract the literal text exactly as-is from the page layout with minimal restructuring, focusing on word-for-word accuracy.\n";
    } else {
      systemInstruction += "- Use standard headings (# ## ###), lists (* or 1.), bold, and italics to recreate the visual hierarchy of the original document beautifully.\n";
    }

    if (extractTables) {
      systemInstruction += "- Convert any tables, grids, or tabular structures into pristine, well-aligned Markdown tables with proper column headers.\n";
    } else {
      systemInstruction += "- Convert tables into bullet points or list formats if they represent data.\n";
    }

    if (cleanSpelling) {
      systemInstruction += "- Quietly fix obvious typos, spelling mistakes, and grammatical slips from the text, making it flow naturally without changing the core meaning.\n";
    }

    if (codeBlocks) {
      systemInstruction += "- Detect source code or scripting segments and isolate them in Markdown code blocks with appropriate language tags (e.g., ```python, ```js, etc.).\n";
    }

    if (language && language !== "Original Language") {
      systemInstruction += `- TRANSLATE the final output Markdown text entirely into ${language}. Keep the same markdown structure and styling but translate the prose content.\n`;
    }

    systemInstruction += "\nAlways focus on maintaining the exact meaning and layout intent of the document. If there are headers or footers like page numbers, omit them to keep the document continuous.";

    // Map common file types to compatible Gemini types
    let mimeType = fileType || "application/pdf";
    if (fileName) {
      const ext = fileName.split(".").pop()?.toLowerCase();
      if (ext === "pdf") mimeType = "application/pdf";
      else if (ext === "png") mimeType = "image/png";
      else if (ext === "jpg" || ext === "jpeg") mimeType = "image/jpeg";
      else if (ext === "webp") mimeType = "image/webp";
      else if (ext === "txt") mimeType = "text/plain";
      else if (ext === "html" || ext === "htm") mimeType = "text/html";
      else if (ext === "md") mimeType = "text/markdown";
      else if (ext === "json") mimeType = "application/json";
      else if (ext === "csv") mimeType = "text/csv";
    }

    // Build the request contents payload
    const documentPart = {
      inlineData: {
        mimeType,
        data: fileData, // Base64 string
      },
    };

    const textPart = {
      text: `Please convert this document "${safeFileName}" into beautiful Markdown using the active settings.`,
    };

    // Use gemini-3.5-flash since it handles multimodal documents exceptionally well
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: {
        parts: [documentPart, textPart],
      },
      config: {
        systemInstruction,
        temperature: 0.2, // Low temperature for high extraction fidelity
      },
    });

    const markdownResult = response.text || "";

    res.json({
      success: true,
      markdown: markdownResult,
    });
  } catch (error: any) {
    console.error("Conversion error:", error);
    res.status(500).json({
      error: "An error occurred during document conversion.",
    });
  }
});

// Configure Vite or Static Files depending on environment
async function setupServer() {
  if (process.env.NODE_ENV !== "production") {
    // Development Mode: Use Vite dev server as middleware
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
    console.log("Vite dev middleware loaded.");
  } else {
    // Production Mode: Serve built static assets from /dist
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
    console.log("Serving static production assets from /dist.");
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running on http://localhost:${PORT}`);
  });
}

setupServer();
