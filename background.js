const API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models";
const EXPLANATION_MODEL = "gemini-3.5-flash-lite";
const ANSWER_MODEL = "gemini-3.5-flash";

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

browser.runtime.onMessage.addListener((message) => {
  if (message?.type !== "essential:ai") {
    return undefined;
  }

  return runGemini(message.mode, message.payload);
});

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
  const isFastAnswer = isClassiAnswer && payload?.m === "f";
  const model = isClassiAnswer && !isFastAnswer ? ANSWER_MODEL : EXPLANATION_MODEL;
  const outputTokenLimit = isClassiAnswer
    ? (isFastAnswer ? fastAnswerOutputTokenLimit(payload) : answerOutputTokenLimit(payload))
    : 760;
  const thinkingLevel = isClassiAnswer && !isFastAnswer ? answerThinkingLevel(payload) : "minimal";
  const requestBody = {
    systemInstruction: {
      parts: [{ text: isFastAnswer ? fastClassiSystemPrompt() : isClassiAnswer ? classiSystemPrompt() : explanationSystemPrompt() }]
    },
    contents: [{
      role: "user",
      parts: [{ text: typeof payload === "string" ? payload : JSON.stringify(payload) }]
    }],
    generationConfig: {
      maxOutputTokens: outputTokenLimit,
      responseMimeType: isClassiAnswer ? "application/json" : "text/plain",
      thinkingConfig: { thinkingLevel },
      ...(isClassiAnswer ? { responseJsonSchema: answerSchema() } : {})
    }
  };

  const response = await fetch(`${API_ROOT}/${model}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey.trim()
    },
    body: JSON.stringify(requestBody)
  });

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
  return [
    "日本語の学習アシスタント。入力本文だけを根拠に、結論→重要点→難語の順で説明する。",
    "復唱と前置きは禁止。不足情報は推測しない。原則500字以内。"
  ].join("\n");
}

function classiSystemPrompt() {
  return [
    "日本語の学習問題を正確に解き、入力qの全項目を同じ順序・同じq番号でJSONへ返す。入力はc=全問共通指示、q=設問配列。設問キーはq=番号,n=設問番号,k=種類,p=問題,o=選択肢,b=対象空欄。",
    "k=sなら選択肢oの配列位置を0始まりでcへ1個、k=mなら正解位置を全て入れる。選択肢本文の先頭にある1、2等は表示文字であり、必ず配列位置で答える。k=tならtに記入用答案を書く。",
    "語句の挿入位置・並べ替え問題は、語句を各候補位置へ実際に代入して完成文を比較する。英語は修飾範囲、語順、主語と動詞、時制を確認し、分詞が句を伴う場合の後置修飾を見落とさない。",
    "全回答を決めた後、設問の指定、完成文の意味・文法、選択肢番号との対応を内部で1回だけ再確認する。検証過程や理由は出力しない。",
    "k=tでbがある場合、問題文を複写せずbの空欄に入る語句だけをtへ書く。同じnに複数の空欄がある場合だけ先頭項目のsへ全空欄を埋めた文章全文を書き、単一空欄と他項目のsは空にする。選択式のtとs、記述式のcは空。字数・形式指定を厳守。JSON以外は禁止。"
  ].join("\n");
}

function fastClassiSystemPrompt() {
  return [
    "各qを解き、同じq番号でJSONだけを返す。k=sはoの0始まり正解位置1個をc、k=mは全正解位置、k=tは記入答案をtへ返す。",
    "選択式はt,sを空、記述式はcを空にする。bがあれば空欄語句だけをtへ書く。同じnの複数空欄だけ先頭sへ完成文を書く。理由不要。"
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
            q: { type: "integer", description: "入力と同じ0始まりの項目番号" },
            c: { type: "array", description: "選択肢配列oの0始まり正解位置。記述式は空配列", items: { type: "integer", minimum: 0 } },
            t: { type: "string", description: "記述欄へ入れる答案。選択式は空文字" },
            s: { type: "string", description: "同一設問に複数空欄がある場合だけ穴埋め後の完成文章。それ以外は空文字" }
          },
          required: ["q", "c", "t", "s"],
          additionalProperties: false
        }
      }
    },
    required: ["a"],
    additionalProperties: false
  };
}

function answerOutputTokenLimit(payload) {
  const questions = Array.isArray(payload) ? payload : Array.isArray(payload?.q) ? payload.q : [];
  const textQuestionCount = questions.filter((item) => item?.k === "t").length;
  return Math.min(3200, Math.max(512, 160 + questions.length * 44 + textQuestionCount * 96));
}

function fastAnswerOutputTokenLimit(payload) {
  const questions = Array.isArray(payload) ? payload : Array.isArray(payload?.q) ? payload.q : [];
  const textQuestionCount = questions.filter((item) => item?.k === "t").length;
  return Math.min(1800, Math.max(256, 80 + questions.length * 32 + textQuestionCount * 72));
}

function answerThinkingLevel(payload) {
  const questions = Array.isArray(payload) ? payload : Array.isArray(payload?.q) ? payload.q : [];
  if (questions.length !== 1 || questions[0]?.k !== "s") return "medium";
  const question = `${payload?.c || ""} ${questions[0]?.p || ""}`;
  const requiresPositionReview = /挿入|位置|並べ替え|並び替え|語順|空所に入る位置|where\s+to\s+put/iu.test(question);
  return requiresPositionReview ? "medium" : "low";
}
