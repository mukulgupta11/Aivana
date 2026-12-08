import {
  GoogleGenerativeAI,
  GoogleGenerativeAIFetchError,
  SchemaType,
  type GenerationConfig,
  type ResponseSchema,
} from "@google/generative-ai";
import { z } from "zod";

let geminiClient: GoogleGenerativeAI | null = null;

export class NonRetriableAIError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetriableAIError";
  }
}

function getGeminiClient(): GoogleGenerativeAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new NonRetriableAIError("GEMINI_API_KEY is not set");
  }

  if (!geminiClient) {
    geminiClient = new GoogleGenerativeAI(apiKey);
  }

  return geminiClient;
}

export const ReviewCommentSchema = z.object({
  file: z.string(),
  line: z.number().transform((n) => Math.max(1, Math.round(n))),
  severity: z.enum(["critical", "high", "medium", "low"]),
  category: z.enum(["bug", "security", "performance", "style", "suggestion"]),
  message: z.string(),
  suggestion: z.string().optional(),
});

export const ReviewResultSchema = z.object({
  summary: z.string(),
  riskScore: z
    .number()
    .min(0)
    .max(100)
    .transform((n) => Math.round(n)),
  comments: z.array(ReviewCommentSchema),
});

export type ReviewComment = z.infer<typeof ReviewCommentSchema>;
export type ReviewResult = z.infer<typeof ReviewResultSchema>;

interface FileChange {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

type ThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";

type Gemini3GenerationConfig = GenerationConfig & {
  thinkingConfig?: {
    thinkingLevel: ThinkingLevel;
  };
};

interface ModelCandidate {
  id: string;
  generationConfig: Gemini3GenerationConfig;
}

const REVIEW_RESPONSE_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    summary: {
      type: SchemaType.STRING,
      description: "Brief summary of changes and overall assessment",
    },
    riskScore: {
      type: SchemaType.INTEGER,
      description: "Overall risk score from 0 to 100",
    },
    comments: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          file: { type: SchemaType.STRING },
          line: { type: SchemaType.INTEGER },
          severity: {
            type: SchemaType.STRING,
            format: "enum",
            enum: ["critical", "high", "medium", "low"],
          },
          category: {
            type: SchemaType.STRING,
            format: "enum",
            enum: ["bug", "security", "performance", "style", "suggestion"],
          },
          message: { type: SchemaType.STRING },
          suggestion: { type: SchemaType.STRING },
        },
        required: ["file", "line", "severity", "category", "message"],
      },
    },
  },
  required: ["summary", "riskScore", "comments"],
};

const PRIMARY_MODEL =
  process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";

function buildModelCandidates(): ModelCandidate[] {
  const candidates: ModelCandidate[] = [];
  const seen = new Set<string>();

  const addCandidate = (
    id: string,
    generationConfig: Gemini3GenerationConfig,
  ) => {
    if (seen.has(id)) return;
    seen.add(id);
    candidates.push({ id, generationConfig });
  };

  // Gemini 3.x models use thinkingLevel instead of custom temperature/topP/topK
  if (PRIMARY_MODEL.startsWith("gemini-3")) {
    addCandidate(PRIMARY_MODEL, {
      maxOutputTokens: 16384,
      responseMimeType: "application/json",
      responseSchema: REVIEW_RESPONSE_SCHEMA,
      thinkingConfig: { thinkingLevel: "LOW" },
    });
  } else {
    addCandidate(PRIMARY_MODEL, {
      temperature: 0.3,
      maxOutputTokens: 8192,
      responseMimeType: "application/json",
      responseSchema: REVIEW_RESPONSE_SCHEMA,
    });
  }

  addCandidate("gemini-3.5-flash-lite", {
    maxOutputTokens: 16384,
    responseMimeType: "application/json",
    responseSchema: REVIEW_RESPONSE_SCHEMA,
    thinkingConfig: { thinkingLevel: "LOW" },
  });

  // Fallback models if a specific free-tier model bucket returns 503 or 429
  addCandidate("gemini-2.5-flash-lite", {
    temperature: 0.3,
    maxOutputTokens: 8192,
    responseMimeType: "application/json",
    responseSchema: REVIEW_RESPONSE_SCHEMA,
  });

  addCandidate("gemini-2.5-flash", {
    temperature: 0.3,
    maxOutputTokens: 8192,
    responseMimeType: "application/json",
    responseSchema: REVIEW_RESPONSE_SCHEMA,
  });

  return candidates;
}

function getHttpStatus(error: unknown): number | undefined {
  if (error instanceof GoogleGenerativeAIFetchError) {
    return error.status;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return undefined;
}

function isTransientOrFallbackableError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status !== undefined) {
    return status === 404 || status === 429 || status >= 500;
  }

  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return (
    message.includes("503") ||
    message.includes("429") ||
    message.includes("service unavailable") ||
    message.includes("high demand") ||
    message.includes("resource_exhausted") ||
    message.includes("fetch failed")
  );
}

function parseReviewJson(raw: string): ReviewResult {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/, "");

  const parsed = JSON.parse(cleaned);
  return ReviewResultSchema.parse(parsed);
}

const SYSTEM_PROMPT = `You are an expert code reviewer. Analyze the provided pull request diff and provide a structured review.

Your review should:
1. Identify bugs, security issues, performance problems, and code style issues
2. Provide a brief summary of the changes
3. Assign a risk score (0-100) based on the complexity and potential issues
4. Give specific, actionable feedback with line numbers

Respond with valid JSON matching this schema:
{
  "summary": "Brief summary of changes and overall assessment",
  "riskScore": 0-100,
  "comments": [
    {
      "file": "path/to/file.ts",
      "line": 42,
      "severity": "critical" | "high" | "medium" | "low",
      "category": "bug" | "security" | "performance" | "style" | "suggestion",
      "message": "What the issue is",
      "suggestion": "How to fix it (optional)"
    }
  ]
}

Severity guide:
- critical: Security vulnerabilities, data loss, crashes
- high: Bugs that will cause issues in production
- medium: Should be fixed but won't break things
- low: Style issues, minor improvements

Be concise but specific. Reference exact line numbers from the diff.`;

export async function reviewCode(
  prTitle: string,
  files: FileChange[],
): Promise<ReviewResult> {
  const diffContent = files
    .filter((f) => f.patch)
    .map(
      (f) => `### ${f.filename} (${f.status})\n\`\`\`diff\n${f.patch}\n\`\`\``,
    )
    .join("\n\n");

  if (!diffContent.trim()) {
    return {
      summary: "No code changes to review (binary files or empty diff).",
      riskScore: 0,
      comments: [],
    };
  }

  const userPrompt = `Review this pull request:

**Title:** ${prTitle}

**Changes:**
${diffContent}`;

  const gemini = getGeminiClient();
  const candidates = buildModelCandidates();
  let lastError: unknown;

  for (const candidate of candidates) {
    try {
      const model = gemini.getGenerativeModel({
        model: candidate.id,
        generationConfig: candidate.generationConfig,
        systemInstruction: SYSTEM_PROMPT,
      });

      const result = await model.generateContent(userPrompt);
      const content = result.response.text();

      if (!content) {
        throw new Error(`Empty response from AI model ${candidate.id}`);
      }

      return parseReviewJson(content);
    } catch (error) {
      lastError = error;
      const status = getHttpStatus(error);
      console.warn(
        `[AI Review] Model ${candidate.id} failed (status: ${status ?? "unknown"}):`,
        error instanceof Error ? error.message : error,
      );

      // Don't retry other models on auth/permission failures (401/403)
      if (status === 401 || status === 403) {
        throw new NonRetriableAIError(
          "Gemini API authentication failed. Check GEMINI_API_KEY configuration.",
        );
      }

      if (!isTransientOrFallbackableError(error)) {
        // Still allow fallback if a model rejected a model-specific config (e.g. 400)
        if (status !== 400) {
          throw error;
        }
      }
    }
  }

  if (isTransientOrFallbackableError(lastError)) {
    throw new Error(
      "Gemini AI is currently experiencing high demand or rate limits across available models. Please try again shortly.",
    );
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to generate AI review");
}
