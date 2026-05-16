
import { GoogleGenAI } from "@google/genai";
import { GameLog, MemoryEntry, MemoryState, AiModel, AppSettings } from "../types";
import { embeddingService } from "./embeddingService";

export class MemoryService {
  private state: MemoryState = {
    worldSummary: "Câu chuyện vừa bắt đầu.",
    chronicle: "",
    memories: [],
    lastSummarizedTurn: 0,
    lastCondensedTurn: 0,
  };

  /**
   * Cập nhật bộ nhớ dựa trên logs mới
   * Sử dụng AI để trích xuất các "atomic memories" (sự kiện/sự thật nguyên tử)
   */
  public async updateMemory(logs: GameLog[], turn: number, force: boolean = false, settings?: AppSettings): Promise<void> {
    // Chỉ bỏ qua lượt 0 (khởi tạo) nếu không ép buộc
    if (!force && turn <= 0) return;

    let apiKeyToUse = process.env.GEMINI_API_KEY || (process.env as any).API_KEY || (import.meta as any).env?.VITE_GEMINI_API_KEY || "";
    
    if (settings?.userApiKeys && settings.userApiKeys.length > 0) {
      apiKeyToUse = settings.userApiKeys[0];
    }

    if (!apiKeyToUse && !settings?.proxyUrl) {
      throw new Error("API key must be set when using the Gemini API. Please check your settings.");
    }

    const ai = new GoogleGenAI({ apiKey: apiKeyToUse });
    
    // Nếu chạy mỗi lượt, ta chỉ cần 3-5 logs gần nhất để nắm bắt ngữ cảnh vừa xảy ra
    const logsWindow = force ? 20 : 5;
    const recentLogs = logs.slice(-logsWindow).map(l => `[${l.type.toUpperCase()}] ${l.content}`).join("\n");

    const extractionPrompt = `
      Bạn là một "Quantum Memory Manager". Nhiệm vụ của bạn là trích xuất các ký ức quan trọng từ nhật ký game RPG dưới đây.
      
      NHẬT KÝ CHI TIẾT (LƯỢT HIỆN TẠI):
      ${recentLogs}

      BỐI CẢNH HIỆN TẠI (TÓM TẮT THẾ GIỚI):
      ${this.state.worldSummary}

      HÃY TRÍCH XUẤT CÁC KÝ ỨC MỚI TỪ NHẬT KÝ TRÊN:
      1. Các sự thật (Facts): Về thế giới, địa điểm, quy luật, hoặc thông tin mới về nhân vật.
      2. Sự kiện (Events): Những hành động, cuộc hội thoại hoặc biến cố vừa xảy ra.
      3. Mối quan hệ (Relationships): Thay đổi trong tình cảm, thái độ hoặc thông tin về NPC.
      4. Sở thích/Thói quen (Preferences): Của MC hoặc NPC.

      TIÊU CHÍ CHẤM ĐIỂM QUAN TRỌNG (importance 1-100):
      - 90-100: Biến cố cực lớn, thay đổi vĩnh viễn thế giới hoặc vận mệnh nhân vật chính.
      - 70-89: Sự kiện quan trọng, gặp NPC mới có tên tuổi, thay đổi lớn trong quan hệ.
      - 40-69: Thông tin hữu ích, hội thoại có chiều sâu, khám phá địa điểm mới.
      - 20-39: Chi tiết nhỏ, thói quen, sở thích.
      - < 20: Thông tin vụn vặt, không cần lưu.

      YÊU CẦU:
      - Mỗi ký ức phải là một câu khẳng định ngắn gọn, độc lập.
      - Nếu không có thông tin gì mới đáng kể, hãy để "extractedMemories" là mảng rỗng [].

      TRẢ VỀ JSON (VÀ CHỈ JSON):
      {
        "newWorldSummary": "Bản tóm tắt thế giới cập nhật (nếu có thay đổi lớn). Ngắn gọn < 150 từ",
        "turnSummary": "Tóm tắt ngắn gọn diễn biến chính của lượt chơi này (1-2 câu).",
        "extractedMemories": [
          { 
            "content": "Nội dung ký ức", 
            "type": "fact/event/relationship/preference", 
            "importance": 1-100,
            "reasoning": "Giải thích ngắn gọn tại sao chấm điểm này"
          }
        ]
      }
    `;

    try {
      let responseText = "";
      const modelName = AiModel.FLASH_3;

      // Ưu tiên Proxy nếu được bật
      if (settings?.proxyUrl && settings?.proxyKey) {
        let apiUrl = settings.proxyUrl.trim().replace(/\/chat\/completions$/, '').replace(/\/completions$/, '').replace(/\/$/, '');
        const finalUrl = apiUrl.startsWith('http') ? `${apiUrl}/chat/completions` : `https://${apiUrl}/chat/completions`;
        const proxyResponse = await fetch(finalUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${settings.proxyKey.trim()}`
          },
          body: JSON.stringify({
            model: settings.proxyModel || modelName,
            messages: [
              { role: 'system', content: 'Bạn là một trợ lý trích xuất ký ức chuyên nghiệp.' },
              { role: 'user', content: extractionPrompt }
            ],
            temperature: 0.1,
            response_format: { type: "json_object" }
          })
        });

        if (proxyResponse.ok) {
          const data = await proxyResponse.json();
          responseText = data.choices?.[0]?.message?.content || data.text || "";
        }
      } 
      
      if (!responseText && apiKeyToUse) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: extractionPrompt,
            config: { responseMimeType: "application/json" }
          });
          responseText = response.text || "";
        } catch (err) {
          console.warn("[SEMANTIC_MEMORY]: Direct API failed", err);
        }
      }

      if (responseText) {
        const jsonStr = this.extractValidJson(responseText);
        const result = JSON.parse(jsonStr);
        
        if (result.newWorldSummary) {
          this.state.worldSummary = result.newWorldSummary;
        }
        this.state.lastSummarizedTurn = turn;

        if (result.extractedMemories && Array.isArray(result.extractedMemories)) {
          for (const mem of result.extractedMemories) {
            if (mem && mem.content && mem.importance >= 20) {
              await this.upsertMemory(mem.content, mem.type || 'event', mem.importance || 50, apiKeyToUse, mem.reasoning, settings, turn);
            }
          }
        }

        if (result.turnSummary) {
          if (!this.state.detailedTurns) this.state.detailedTurns = [];
          
          // Kiểm tra xem lượt này đã có chưa (để tránh trùng lặp khi update lại)
          const existingTurnIndex = this.state.detailedTurns.findIndex(t => t.turn === turn);
          if (existingTurnIndex >= 0) {
            this.state.detailedTurns[existingTurnIndex].summary = result.turnSummary;
          } else {
            this.state.detailedTurns.push({ turn, summary: result.turnSummary });
          }
          
          if (!this.state.epochs) this.state.epochs = [];
          if (!this.state.greatEpochs) this.state.greatEpochs = [];

          const currentEpochCount = this.state.epochs.length;
          // Mỗi kỷ nguyên = 5 lượt
          if (this.state.detailedTurns.length >= (currentEpochCount + 1) * 5) {
            await this.condenseEpoch(currentEpochCount + 1, settings, apiKeyToUse);
          }
          
          const currentGreatEpochCount = this.state.greatEpochs.length;
          // Mỗi đại kỷ nguyên = 3 kỷ nguyên
          if (this.state.epochs.length >= (currentGreatEpochCount + 1) * 3) {
            await this.condenseGreatEpoch(currentGreatEpochCount + 1, settings, apiKeyToUse);
          }
        }

        // Vẫn giữ cơ chế cũ nếu cần
        if (turn > 0 && turn % 100 === 0 && turn !== this.state.lastCondensedTurn) {
          await this.condenseHistory(logs, turn, settings);
        }

        this.cleanupMemories();
      }
    } catch (e) {
      console.error("[SEMANTIC_MEMORY]: Update failed:", e);
    }
  }

  /**
   * Tạo lại toàn bộ ký ức từ đầu dựa trên tất cả logs
   */
  public async regenerateAllMemories(logs: GameLog[], turn: number, settings?: AppSettings): Promise<void> {
    this.state.memories = [];
    this.state.worldSummary = "Đang phân tích lại toàn bộ câu chuyện...";
    
    // Chia logs thành các khối 20 lượt để phân tích dần
    const chunkSize = 20;
    for (let i = 0; i < logs.length; i += chunkSize) {
      const chunk = logs.slice(i, i + chunkSize);
      const currentTurn = Math.min(i + chunkSize, turn);
      await this.updateMemory(chunk, currentTurn, true, settings);
    }
  }

  private cleanupMemories() {
    // Tự động ghim ký ức trên 85 điểm và giữ lại ký ức trên 20 điểm
    this.state.memories = this.state.memories.filter(m => {
      if (m.metadata.importance > 85) {
        m.metadata.isPinned = true;
      }
      return m.metadata.importance >= 20;
    });

    // Giới hạn số lượng ký ức để tránh quá tải
    if (this.state.memories.length > 300) {
      this.state.memories.sort((a, b) => {
        if (a.metadata.isPinned && !b.metadata.isPinned) return -1;
        if (!a.metadata.isPinned && b.metadata.isPinned) return 1;
        const scoreA = (a.metadata.importance * 2) + ((a.metadata.turn || 0) / 100);
        const scoreB = (b.metadata.importance * 2) + ((b.metadata.turn || 0) / 100);
        return scoreB - scoreA;
      });
      this.state.memories = this.state.memories.slice(0, 300);
    }
  }

  private extractValidJson(text: string): string {
    const jsonRegex = /\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g;
    const matches = text.match(jsonRegex);
    if (matches && matches.length > 0) {
      return matches.reduce((a, b) => a.length > b.length ? a : b);
    }
    const simpleMatch = text.match(/\{[\s\S]*\}/);
    return simpleMatch ? simpleMatch[0] : text;
  }

  /**
   * Thêm hoặc cập nhật một ký ức dựa trên độ tương đồng ngữ nghĩa
   */
  private async upsertMemory(content: string, type: any, importance: number, apiKey?: string, reasoning?: string, settings?: AppSettings, turn?: number): Promise<void> {
    const embedding = await embeddingService.getEmbedding(content, apiKey, settings);
    
    // Tìm xem có ký ức nào tương tự không (để cập nhật thay vì thêm mới)
    let existingIdx = -1;
    let maxSim = 0;

    for (let i = 0; i < this.state.memories.length; i++) {
      const sim = embeddingService.cosineSimilarity(embedding, this.state.memories[i].embedding);
      if (sim > 0.92) { // Độ tương đồng rất cao, coi như cùng một chủ đề
        if (sim > maxSim) {
          maxSim = sim;
          existingIdx = i;
        }
      }
    }

    const now = Date.now();
    if (existingIdx > -1) {
      // Cập nhật ký ức cũ
      this.state.memories[existingIdx].content = content;
      this.state.memories[existingIdx].embedding = embedding;
      this.state.memories[existingIdx].metadata.lastUpdated = now;
      this.state.memories[existingIdx].metadata.importance = Math.max(this.state.memories[existingIdx].metadata.importance, importance);
      this.state.memories[existingIdx].metadata.turn = turn ?? this.state.memories[existingIdx].metadata.turn;
      if (reasoning) this.state.memories[existingIdx].metadata.reasoning = reasoning;
    } else {
      // Thêm ký ức mới
      this.state.memories.push({
        id: Math.random().toString(36).substring(2, 11),
        content,
        embedding,
        metadata: {
          type,
          importance,
          reasoning,
          timestamp: now,
          lastUpdated: now,
          turn,
        }
      });
    }
  }

  /**
   * Lấy ngữ cảnh bộ nhớ dựa trên hành động hiện tại
   */
  public getMemoryContext(actionEmbedding?: number[]): string {
    let relevantMemories: string[] = [];
    
    if (actionEmbedding && actionEmbedding.length > 0 && this.state.memories.length > 0) {
      const scored = this.state.memories.map(m => ({
        content: m.content,
        score: embeddingService.cosineSimilarity(actionEmbedding, m.embedding)
      }));

      // Lấy top 8 ký ức liên quan nhất, lọc theo ngưỡng 0.6
      const filtered = scored
        .sort((a, b) => b.score - a.score)
        .filter(m => m.score > 0.6);

      // Nếu không có cái nào trên 0.6, lấy top 3 cái cao nhất bất kể điểm số
      relevantMemories = (filtered.length > 0 ? filtered.slice(0, 8) : scored.sort((a, b) => b.score - a.score).slice(0, 3))
        .map(m => `- ${m.content}`);
    }

    return `
      [ WORLD SUMMARY ]:
      ${this.state.worldSummary}

      [ WORLD CHRONICLE (LONG-TERM HISTORY) ]:
      ${this.state.chronicle || "Chưa có biên niên sử dài hạn."}

      [ RELEVANT SEMANTIC MEMORIES ]:
      ${relevantMemories.length > 0 ? relevantMemories.join("\n") : "Không có ký ức liên quan trực tiếp."}
    `;
  }

    private async condenseEpoch(epochNumber: number, settings?: AppSettings, apiKey?: string): Promise<void> {
    if (!this.state.detailedTurns) return;
    const startIndex = (epochNumber - 1) * 5;
    const turnsToCondense = this.state.detailedTurns.slice(startIndex, startIndex + 5);
    if (turnsToCondense.length === 0) return;

    const summaries = turnsToCondense.map(t => `[Lượt ${t.turn}]: ${t.summary}`).join("\n");
    const prompt = `
      Nhiệm vụ: Tóm tắt 5 lượt chơi vừa qua thành một "Kỷ Nguyên" ngắn gọn.
      
      CÁC LƯỢT CHƠI:
      ${summaries}

      Hãy viết một đoạn văn (khoảng 3-5 câu) tóm tắt các sự kiện chính, quyết định và tiến triển quan trọng.
    `;
    
    try {
      const summary = await this.callAI(prompt, settings, apiKey);
      if (summary) {
        if (!this.state.epochs) this.state.epochs = [];
        // Kiểm tra tránh trùng lặp
        const existing = this.state.epochs.findIndex(e => e.epochNumber === epochNumber);
        if (existing >= 0) {
          this.state.epochs[existing].summary = summary;
        } else {
          this.state.epochs.push({ epochNumber, summary });
        }
      }
    } catch (error) {
      console.error("[SEMANTIC_MEMORY] Failed to condense Epoch:", error);
    }
  }

  private async condenseGreatEpoch(greatEpochNumber: number, settings?: AppSettings, apiKey?: string): Promise<void> {
    if (!this.state.epochs) return;
    const startIndex = (greatEpochNumber - 1) * 3;
    const epochsToCondense = this.state.epochs.slice(startIndex, startIndex + 3);
    if (epochsToCondense.length === 0) return;

    const summaries = epochsToCondense.map(e => `[Kỷ Nguyên ${e.epochNumber}]: ${e.summary}`).join("\n");
    const prompt = `
      Nhiệm vụ: Tóm tắt 3 Kỷ Nguyên (15 lượt chơi) vừa qua thành một "Đại Kỷ Nguyên".
      
      CÁC KỶ NGUYÊN:
      ${summaries}

      Hãy viết một bản tường thuật sự thi (khoảng 100-150 từ) tóm tắt quá trình phát triển dài hạn, những biến cố lớn và sự định hình thế giới/nhân vật trong giai đoạn này.
    `;
    
    try {
      const summary = await this.callAI(prompt, settings, apiKey);
      if (summary) {
        if (!this.state.greatEpochs) this.state.greatEpochs = [];
        // Kiểm tra tránh trùng lặp
        const existing = this.state.greatEpochs.findIndex(e => e.greatEpochNumber === greatEpochNumber);
        if (existing >= 0) {
          this.state.greatEpochs[existing].summary = summary;
        } else {
          this.state.greatEpochs.push({ greatEpochNumber, summary });
        }
      }
    } catch (error) {
      console.error("[SEMANTIC_MEMORY] Failed to condense Great Epoch:", error);
    }
  }

  private async callAI(prompt: string, settings?: AppSettings, apiKey?: string): Promise<string> {
    const modelToUse = AiModel.FLASH_3;
    
    if (settings?.proxyUrl && settings?.proxyKey) {
      let apiUrl = settings.proxyUrl.trim().replace(/\/chat\/completions$/, '').replace(/\/completions$/, '').replace(/\/$/, '');
      const finalUrl = apiUrl.startsWith('http') ? `${apiUrl}/chat/completions` : `https://${apiUrl}/chat/completions`;
      const response = await fetch(finalUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${settings.proxyKey}`
        },
        body: JSON.stringify({
          model: settings.proxyModel || modelToUse,
          messages: [
            { role: 'system', content: 'Bạn là một chuyên gia tổng hợp lịch sử.' },
            { role: 'user', content: prompt }
          ],
          temperature: 0.3
        })
      });
      if (response.ok) {
        const data = await response.json();
        return data.choices?.[0]?.message?.content || data.text || "";
      }
    } else {
      let apiKeyToUse = apiKey || process.env.GEMINI_API_KEY || (process.env as any).API_KEY;
      if (settings?.userApiKeys && settings.userApiKeys.length > 0) {
        apiKeyToUse = settings.userApiKeys[0];
      }
      if (apiKeyToUse) {
        const ai = new GoogleGenAI({ apiKey: apiKeyToUse });
        const response = await ai.models.generateContent({
          model: modelToUse,
          contents: prompt,
          config: { temperature: 0.3 }
        });
        return response.text || "";
      }
    }
    return "";
  }

  /**
   * Cô đọng lịch sử 100 lượt gần nhất vào Biên niên sử (Chronicle)
   * Yêu cầu hoàn thành cơ chế này mới có thể chơi tiếp (Blocking)
   * Hỗ trợ Proxy và cơ chế thử lại vô hạn
   */
  private async condenseHistory(logs: GameLog[], turn: number, settings?: AppSettings): Promise<void> {
    const startTurn = this.state.lastCondensedTurn || 0;
    const endTurn = turn;
    
    // Lấy tất cả các bản tóm tắt từ lượt startTurn đến endTurn
    const summariesToCondense = logs
      .filter(l => l.type === 'narrator' && l.summary)
      .slice(startTurn, endTurn)
      .map((l, i) => `[Lượt ${startTurn + i + 1}]: ${l.summary}`)
      .join("\n");

    if (!summariesToCondense) return;

    const prompt = `
      Bạn là một "Chronicle Weaver" chuyên nghiệp. Nhiệm vụ của bạn là cô đọng 100 lượt chơi vừa qua thành một đoạn văn ngắn gọn nhưng đầy đủ các sự kiện quan trọng nhất.
      
      CÁC BẢN TÓM TẮT CHI TIẾT:
      ${summariesToCondense}

      YÊU CẦU:
      1. Viết một đoạn văn duy nhất (khoảng 150-200 từ).
      2. Tập trung vào: Diễn biến chính, sự thay đổi quan trọng của nhân vật, và kết quả cuối cùng của giai đoạn này.
      3. Giữ giọng văn kể chuyện, khách quan, súc tích.
      4. Ngôn ngữ: Tiếng Việt.

      HÃY TRẢ VỀ CHỈ ĐOẠN VĂN CÔ ĐỌNG.
    `;

    const modelToUse = AiModel.FLASH_3;
    const tempToUse = 0.3; // Tối ưu cho tóm tắt (giảm thiểu sáng tạo quá đà, giữ tính xác thực)

    let retryCount = 0;
    while (true) {
      try {
        
        let condensedText = "";

        // Ưu tiên Proxy nếu được bật
        if (settings?.proxyUrl && settings?.proxyKey) {
          let apiUrl = settings.proxyUrl.trim().replace(/\/chat\/completions$/, '').replace(/\/completions$/, '').replace(/\/$/, '');
          const finalUrl = apiUrl.startsWith('http') ? `${apiUrl}/chat/completions` : `https://${apiUrl}/chat/completions`;
          const proxyResponse = await fetch(finalUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${settings.proxyKey}`
            },
            body: JSON.stringify({
              model: settings.proxyModel || modelToUse,
              messages: [
                { role: 'system', content: 'Bạn là một trợ lý tóm tắt lịch sử game chuyên nghiệp.' },
                { role: 'user', content: prompt }
              ],
              temperature: tempToUse
            })
          });

          if (!proxyResponse.ok) {
            throw new Error(`Proxy error: ${proxyResponse.statusText}`);
          }

          const data = await proxyResponse.json();
          condensedText = data.choices?.[0]?.message?.content || data.text || "";
        } else {
          // Sử dụng API Key trực tiếp
          let apiKey = process.env.GEMINI_API_KEY || (process.env as any).API_KEY || (import.meta as any).env?.VITE_GEMINI_API_KEY || "";
          if (settings?.userApiKeys && settings.userApiKeys.length > 0) {
            apiKey = settings.userApiKeys[0];
          }

          if (!apiKey) throw new Error("No API Key available for condensation.");

          const ai = new GoogleGenAI({ apiKey });
          const response = await ai.models.generateContent({
            model: modelToUse,
            contents: [{ parts: [{ text: prompt }] }],
            config: { temperature: tempToUse }
          });
          condensedText = response.text?.trim() || "";
        }

        if (condensedText) {
          const timestamp = new Date().toLocaleDateString('vi-VN');
          const newEntry = `\n\n[ GIAI ĐOẠN LƯỢT ${startTurn + 1} - ${endTurn} (${timestamp}) ]\n${condensedText}`;
          this.state.chronicle = (this.state.chronicle || "") + newEntry;
          this.state.lastCondensedTurn = endTurn;
          return; // Thoát vòng lặp khi thành công
        } else {
          throw new Error("AI returned empty response for chronicle.");
        }
      } catch (e: any) {
        retryCount++;
        
        // Cơ chế thử lại vô hạn với delay tăng dần (max 10s)
        const delay = Math.min(1000 * retryCount, 10000);
        await new Promise(r => setTimeout(r, delay));
        
        // Nếu lỗi quá nhiều, log ra để người dùng biết hệ thống vẫn đang cố gắng
        if (retryCount % 5 === 0) {
          // Silent retry
        }
      }
    }
  }

  public setState(state: MemoryState) {
    // Đảm bảo cấu trúc dữ liệu cũ vẫn tương thích nếu có
    this.state = {
      worldSummary: state.worldSummary || "Câu chuyện vừa bắt đầu.",
      chronicle: state.chronicle || "",
      memories: state.memories || [],
      lastSummarizedTurn: state.lastSummarizedTurn || 0,
      lastCondensedTurn: state.lastCondensedTurn || 0,
      detailedTurns: state.detailedTurns || [],
      epochs: state.epochs || [],
      greatEpochs: state.greatEpochs || [],
    };
  }

  public getState(): MemoryState {
    return this.state;
  }

  public deleteMemory(id: string): void {
    this.state.memories = this.state.memories.filter(m => m.id !== id);
  }

  public togglePin(id: string): void {
    const mem = this.state.memories.find(m => m.id === id);
    if (mem) {
      mem.metadata.isPinned = !mem.metadata.isPinned;
    }
  }

  public bulkDelete(filter: (m: MemoryEntry) => boolean): void {
    this.state.memories = this.state.memories.filter(m => !filter(m));
  }
}

export const memoryService = new MemoryService();
