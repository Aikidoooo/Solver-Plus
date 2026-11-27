const API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models";
const FAST_MODEL = "gemini-3.5-flash-lite";
const REQUEST_TIMEOUT_MS = 25000;

// MV3のEvent Page復帰時に取りこぼさないよう、メッセージリスナーを最優先で同期登録する。
browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "essential:ping") {
    return Promise.resolve({ ok: true, id: browser.runtime.id || "local" });
  }
  if (message?.type !== "essential:ai") {
    return undefined;
  }

  return runGemini(message.mode, message.payload);
});

browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const targetUrl = changeInfo.url || tab?.url;
  if ((changeInfo.status !== "complete" && !changeInfo.url) || !isSupportedPageUrl(targetUrl)) {
    return undefined;
  }
  return injectContentScript(tabId);
});

browser.webNavigation?.onHistoryStateUpdated?.addListener((details) => {
  if (details.frameId !== 0 || !isSupportedPageUrl(details.url)) {
    return undefined;
  }
  return injectContentScript(details.tabId);
});

browser.action.onClicked.addListener((tab) => {
  if (!Number.isInteger(tab?.id) || !isSupportedPageUrl(tab.url)) {
    return undefined;
  }
  return injectContentScript(tab.id);
});

browser.runtime.onStartup?.addListener(() => {
  void injectIntoOpenTabs();
});

browser.runtime.onInstalled?.addListener(() => {
  void injectIntoOpenTabs();
});

void injectIntoOpenTabs();

function isSupportedPageUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" && (url.hostname === "classi.jp" || url.hostname.endsWith(".classi.jp")))
      || (url.protocol === "https:" && url.hostname === "loilonote.app" && url.pathname.startsWith("/_/"));
  } catch {
    return false;
  }
}

async function injectIntoOpenTabs() {
  try {
    const tabs = await browser.tabs.query({});
    await Promise.all(tabs
      .filter((tab) => Number.isInteger(tab.id) && isSupportedPageUrl(tab.url))
      .map((tab) => injectContentScript(tab.id)));
  } catch (error) {
    console.warn("Solver Plus: 開いているタブへの再注入に失敗しました", error);
  }
}

async function injectContentScript(tabId) {
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });
    await browser.action.setBadgeText({ tabId, text: "" });
    await browser.action.setTitle({ tabId, title: "Solver Plus" });
    return true;
  } catch (error) {
    await browser.action.setBadgeBackgroundColor({ tabId, color: "#ef6a6a" }).catch(() => {});
    await browser.action.setBadgeText({ tabId, text: "!" }).catch(() => {});
    await browser.action.setTitle({ tabId, title: "Solver Plusをこのページで有効化するには左クリック" }).catch(() => {});
    console.warn(`Solver Plus: タブ${tabId}への注入に失敗しました`, error);
    return false;
  }
}

async function runGemini(mode, payload) {
  const { aiApiKey = "", geminiApiKey = "" } = await browser.storage.local.get(["aiApiKey", "geminiApiKey"]);
  const apiKey = aiApiKey || geminiApiKey;
  if (!apiKey.trim()) {
    throw new Error("AI APIキーが未設定です。パネルの設定から保存してください。");
  }

  const isClassiAnswer = mode === "classi-answer";
  const outputTokenLimit = isClassiAnswer ? fastAnswerOutputTokenLimit(payload) : 760;
  const requestBody = {
    systemInstruction: {
      parts: [{ text: isClassiAnswer ? fastClassiSystemPrompt() : explanationSystemPrompt() }]
    },
    contents: [{
      role: "user",
      parts: [{ text: typeof payload === "string" ? payload : JSON.stringify(payload) }]
    }],
    generationConfig: {
      maxOutputTokens: outputTokenLimit,
      responseMimeType: isClassiAnswer ? "application/json" : "text/plain",
      thinkingConfig: { thinkingLevel: "minimal" },
      ...(isClassiAnswer ? { responseJsonSchema: answerSchema() } : {})
    }
  };

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : 0;
  let response;
  try {
    response = await fetch(`${API_ROOT}/${FAST_MODEL}:generateContent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey.trim()
      },
      body: JSON.stringify(requestBody),
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("AI応答がタイムアウトしました。再度お試しください。");
    }
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || `AI APIエラー (${response.status})`;
    throw new Error(detail);
  }

  const text = data?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || "")
    .join("")
    .trim();

  if (!text) {
    throw new Error("AIから文章を受け取れませんでした。安全設定またはAPI設定を確認してください。");
  }

  const usage = data?.usageMetadata || {};
  return {
    text,
    usage: {
      input: Number(usage.promptTokenCount) || 0,
      output: (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0)
    }
  };
}

function explanationSystemPrompt() {
  return "日本語学習アシスタント。入力本文のみから結論→要点→難語の順で簡潔に解説。前置き・推測禁止、500字以内。";
}

function fastClassiSystemPrompt() {
  return [
    "各qを解き同じq番号でJSONだけ返す。k=sはo(ro時はq=roのo)の0始まり正解1個をc、k=mは全正解位置をc、k=tは答案をtへ返す。",
    "bがあれば空欄語句のみtへ、同n複数空欄の先頭のみsへ完成文。不要キー(t,s,c)は省略可。理由不要。"
  ].join("\n");
}

function answerSchema() {
  return {
    type: "object",
    properties: {
      a: {
        type: "array",
        items: {
          type: "object",
          properties: {
            q: { type: "integer", description: "入力q番号" },
            c: { type: "array", description: "oの0始まり位置", items: { type: "integer", minimum: 0 } },
            t: { type: "string", description: "記述答案" },
            s: { type: "string", description: "複数空欄完成文" }
          },
          required: ["q"],
          additionalProperties: false
        }
      }
    },
    required: ["a"],
    additionalProperties: false
  };
}

function fastAnswerOutputTokenLimit(payload) {
  const questions = Array.isArray(payload) ? payload : Array.isArray(payload?.q) ? payload.q : [];
  const textQuestionCount = questions.filter((item) => item?.k === "t").length;
  return Math.min(1600, Math.max(256, 64 + questions.length * 24 + textQuestionCount * 64));
}
