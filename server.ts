import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

// Load environment variables
dotenv.config();

const app = express();
const PORT = 3000;

// Configure body parser with high limit to handle uploaded document base64 payloads
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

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
app.post("/api/convert", async (req, res) => {
  try {
    const { fileName, fileType, fileData, options } = req.body;

    if (!fileData) {
      return res.status(400).json({ error: "No document data provided." });
    }

    const ai = getAiClient();

    // Default configuration options
    const style = options?.style || "Standard Markdown";
    const extractTables = options?.extractTables !== false;
    const cleanSpelling = !!options?.cleanSpelling;
    const codeBlocks = options?.codeBlocks !== false;
    const language = options?.language || "Original Language";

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
      text: `Please convert this document "${fileName || 'document'}" into beautiful Markdown using the active settings.`,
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
      error: error.message || "An error occurred during document conversion.",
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
