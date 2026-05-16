
import { GoogleGenAI } from "@google/genai";
import { AppSettings } from "../types";

export class EmbeddingService {
  private ai: GoogleGenAI | null = null;

  private getAi(providedKey?: string): GoogleGenAI {
    const apiKey = providedKey || process.env.GEMINI_API_KEY || (process.env as any).API_KEY || (import.meta as any).env?.VITE_GEMINI_API_KEY || "";
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is not set for EmbeddingService");
    }
    // Always create a new instance if a key is provided to ensure we use the latest one
    if (providedKey || !this.ai) {
      return new GoogleGenAI({ apiKey });
    }
    return this.ai;
  }

  /**
   * Generates an embedding for the given text using gemini-embedding-2-preview.
   * Falls back to gemini-embedding-001 if the primary model fails.
   */
  public async getEmbedding(text: string, apiKey?: string, settings?: AppSettings): Promise<number[]> {
    const primaryModel = "gemini-embedding-2-preview";
    const fallbackModel = "text-embedding-004"; // More common fallback

    // 1. Try via Proxy if configured
    if (settings?.proxyUrl && settings?.proxyKey) {
      try {
        // If the proxyModel is a chat model, we still try it but some proxies are smart enough 
        // to handle it or the user might have set an embedding model there.
        return await this.getEmbeddingViaProxy(text, settings.proxyModel || primaryModel, settings);
      } catch (proxyError) {
        console.warn("Proxy embedding failed, trying direct API:", proxyError);
      }
    }

    // 2. Try Direct via primaryModel
    try {
      const ai = this.getAi(apiKey);
      const result = await ai.models.embedContent({
        model: primaryModel,
        contents: [{ parts: [{ text }] }]
      });
      return result.embeddings[0].values;
    } catch (primaryError) {
      console.warn(`Direct primary embedding (${primaryModel}) failed, trying fallback:`, primaryError);
      
      // 3. Try Fallback
      try {
        const ai = this.getAi(apiKey);
        const fallbackResult = await ai.models.embedContent({
          model: fallbackModel,
          contents: [{ parts: [{ text }] }]
        });
        return fallbackResult.embeddings[0].values;
      } catch (fallbackError) {
        // Last resort: old stable model
        try {
            const ai = this.getAi(apiKey);
            const oldResult = await ai.models.embedContent({
              model: "gemini-embedding-001",
              contents: [{ parts: [{ text }] }]
            });
            return oldResult.embeddings[0].values;
        } catch (lastError) {
            console.error("All embedding attempts failed (Proxy + Direct):", lastError);
            return new Array(768).fill(0); 
        }
      }
    }
  }

  private async getEmbeddingViaProxy(text: string, model: string, settings: AppSettings): Promise<number[]> {
    // Determine the likely embedding model if it's currently a chat model
    let modelToUse = model;
    if (model.includes('gpt-4') || model.includes('gpt-3.5')) {
        modelToUse = 'text-embedding-3-small';
    } else if (model.includes('gemini-') && !model.includes('embedding')) {
        modelToUse = 'text-embedding-004';
    }

    let baseUrl = settings.proxyUrl.trim().replace(/\/chat\/completions$/, '').replace(/\/completions$/, '').replace(/\/$/, '');
    if (!baseUrl.startsWith('http')) {
      baseUrl = `https://${baseUrl}`;
    }
    
    // OpenAI standard is /embeddings, but some proxies are at /v1/embeddings
    const embeddingUrl = baseUrl.endsWith('/embeddings') ? baseUrl : `${baseUrl}/embeddings`;

    const response = await fetch(embeddingUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${settings.proxyKey?.trim()}`
      },
      body: JSON.stringify({
        model: modelToUse,
        input: text
      })
    });

    if (!response.ok) {
      let errorDetail = "";
      try {
        const errorJson = await response.json();
        errorDetail = errorJson?.error?.message || errorJson?.error || JSON.stringify(errorJson);
      } catch (e) {
        errorDetail = response.statusText || `Status ${response.status}`;
      }
      throw new Error(`Proxy embedding error: ${response.status} ${response.statusText} - ${errorDetail}`);
    }

    const data = await response.json();
    // OpenAI format: data.data[0].embedding
    if (data.data && Array.isArray(data.data) && data.data[0] && data.data[0].embedding) {
      return data.data[0].embedding;
    }
    // Gemini format via proxy: data.embeddings[0].values
    if (data.embeddings && data.embeddings[0] && data.embeddings[0].values) {
      return data.embeddings[0].values;
    }
    // Single embedding format: data.embedding
    if (data.embedding && Array.isArray(data.embedding)) {
        return data.embedding;
    }
    
    throw new Error(`Unknown embedding response format from proxy at ${embeddingUrl}. Response: ${JSON.stringify(data).substring(0, 200)}`);
  }

  /**
   * Generates a multimodal embedding (e.g., text + image).
   * Falls back to gemini-embedding-001 (text-only) if the primary model fails.
   */
  public async getMultimodalEmbedding(parts: any[], apiKey?: string, settings?: AppSettings): Promise<number[]> {
    const primaryModel = "gemini-embedding-2-preview";
    
    try {
      // Proxy cho multimodal embedding thường phức tạp hơn, tạm thời fallback về text-only nếu dùng proxy
      if (settings?.proxyUrl && settings?.proxyKey) {
        const textContent = parts.filter(p => p.text).map(p => p.text).join(" ");
        return await this.getEmbeddingViaProxy(textContent, settings.proxyModel || primaryModel, settings);
      }

      const ai = this.getAi(apiKey);
      const result = await ai.models.embedContent({
        model: primaryModel,
        contents: [{ parts }]
      });
      return result.embeddings[0].values;
    } catch (error) {
      console.warn("Primary multimodal embedding failed, falling back to text-only embedding:", error);
      try {
        const textContent = parts
          .filter(p => p.text)
          .map(p => p.text)
          .join(" ");
        
        if (!textContent) {
          console.error("No text content available for fallback embedding.");
          return new Array(768).fill(0);
        }

        return await this.getEmbedding(textContent, apiKey, settings);
      } catch (fallbackError) {
        console.error("Fallback multimodal embedding failed:", fallbackError);
        return new Array(768).fill(0);
      }
    }
  }

  /**
   * Calculates cosine similarity between two vectors.
   */
  public cosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length) return 0;
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }
}

export const embeddingService = new EmbeddingService();
