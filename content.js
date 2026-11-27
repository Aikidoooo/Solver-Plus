(() => {
  "use strict";

  const previousHost = document.getElementById("essential-extension-root");
  if (document.documentElement.dataset.essentialLoaded === "true" && previousHost) {
    return;
  }
  previousHost?.remove();
  document.documentElement.dataset.essentialLoaded = "initializing";

  const state = {
    opened: true,
    busy: false,
    answerMode: "standard",
    answerAuto: false,
    route: location.href,
    pageSignature: "",
    routeCheckTimer: 0,
    autoAnswerTimer: 0,
    lastAutoAnswerKey: "",
    requestId: 0,
    dragStartY: 0,
    dragStartTop: 0,
    dragging: false,
    aiCache: new Map()
  };

  const host = document.createElement("div");
  host.id = "essential-extension-root";
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.zIndex = "2147483647";
  host.style.pointerEvents = "none";
  host.style.setProperty("display", "block", "important");
  mountHost();

  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `${styles()}${panelMarkup()}`;

  const panel = shadow.querySelector(".essential-panel");
  const handle = shadow.querySelector(".essential-handle");
  const motion = createMotionSystem();
  const panelSlide = motion.spring(0, (value) => {
    panel.style.setProperty("--panel-x", `${value}px`);
    panel.style.setProperty("--open-progress", String(1 - value / panelTravel()));
  });
  const panelLift = motion.spring(0, (value) => panel.style.setProperty("--panel-y", `${value}px`));
  installPressMotion();
  const readButton = shadow.querySelector("[data-action='read']");
  const answerButton = shadow.querySelector("[data-action='answer']");
  const answerModeControl = shadow.querySelector(".essential-answer-mode");
  const answerModeButtons = [...shadow.querySelectorAll("[data-answer-mode]")];
  const answerAutoControl = shadow.querySelector(".essential-auto-mode");
  const answerAutoToggle = shadow.querySelector("[data-answer-auto]");
  const settingsButton = shadow.querySelector("[data-action='settings']");
  const saveButton = shadow.querySelector("[data-action='save-key']");
  const keyInput = shadow.querySelector(".essential-key-input");
  const settings = shadow.querySelector(".essential-settings");
  const output = shadow.querySelector(".essential-output");
  const status = shadow.querySelector(".essential-status");
  const versionLabel = shadow.querySelector("[data-version]");
  versionLabel.textContent = `v${browser.runtime.getManifest().version}`;

  if (!isClassiPage()) {
    answerButton.hidden = true;
    answerModeControl.hidden = true;
    answerAutoControl.hidden = true;
  }

  restorePreferences();
  handle.addEventListener("click", togglePanel);
  handle.addEventListener("pointerdown", beginDrag);
  readButton.addEventListener("click", readPage);
  answerButton.addEventListener("click", () => answerClassiQuestions());
  answerModeButtons.forEach((button) => button.addEventListener("click", () => setAnswerMode(button.dataset.answerMode)));
  answerAutoToggle.addEventListener("change", () => setAnswerAuto(answerAutoToggle.checked));
  settingsButton.addEventListener("click", () => {
    settings.hidden = !settings.hidden;
    if (!settings.hidden) keyInput.focus();
  });
  saveButton.addEventListener("click", saveApiKey);
  window.addEventListener("pointermove", dragPanel, { passive: false });
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);
  window.addEventListener("resize", clampPanel);

  state.pageSignature = pageContentSignature();
  const pageObserver = new MutationObserver(schedulePageChangeCheck);
  pageObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  document.documentElement.dataset.essentialLoaded = "true";
  setInterval(() => {
    ensureHostMounted();
    detectRouteChange();
  }, 600);

  function mountHost() {
    (document.body || document.documentElement).append(host);
  }

  function ensureHostMounted() {
    if (!host.isConnected) mountHost();
  }

  async function restorePreferences() {
    const stored = await browser.storage.local.get(["panelTop", "aiApiKey", "geminiApiKey", "answerMode", "answerAuto"]);
    const defaultTop = Math.max(16, (innerHeight - panel.offsetHeight) / 2);
    panel.style.top = `${clamp(stored.panelTop ?? defaultTop, 12, Math.max(12, innerHeight - 110))}px`;
    keyInput.value = stored.aiApiKey || stored.geminiApiKey || "";
    updateAnswerMode(stored.answerMode === "fast" ? "fast" : "standard");
    updateAnswerAuto(Boolean(stored.answerAuto));
  }

  function setAnswerMode(mode) {
    updateAnswerMode(mode);
    void browser.storage.local.set({ answerMode: state.answerMode });
    showStatus(state.answerMode === "fast" ? "高速モード · 1秒未満を目標" : "標準モード · 精度を優先", "neutral");
  }

  function updateAnswerMode(mode) {
    state.answerMode = mode === "fast" ? "fast" : "standard";
    answerModeButtons.forEach((button) => {
      const selected = button.dataset.answerMode === state.answerMode;
      button.setAttribute("aria-pressed", String(selected));
      button.classList.toggle("is-selected", selected);
    });
    refreshAnswerModeControls();
  }

  function setAnswerAuto(enabled) {
    if (enabled && !state.answerAuto) state.lastAutoAnswerKey = "";
    updateAnswerAuto(enabled);
    void browser.storage.local.set({ answerAuto: state.answerAuto });
    showStatus(state.answerAuto ? "Autoオン · 問題を検知して自動回答" : "Autoオフ · 選択中のモードを使用", "neutral");
  }

  function updateAnswerAuto(enabled) {
    state.answerAuto = Boolean(enabled);
    answerAutoToggle.checked = state.answerAuto;
    answerModeControl.classList.toggle("is-auto", state.answerAuto);
    refreshAnswerModeControls();
    if (state.answerAuto) scheduleAutoAnswer();
    else clearTimeout(state.autoAnswerTimer);
  }

  function refreshAnswerModeControls() {
    answerModeButtons.forEach((button) => { button.disabled = state.busy || state.answerAuto; });
    answerAutoToggle.disabled = state.busy;
  }

  function togglePanel(event) {
    if (state.suppressClick) { state.suppressClick = false; return; }
    state.opened = !state.opened;
    settlePanel();
  }

  function panelTravel() {
    return panel.offsetWidth - handle.offsetWidth;
  }

  function settlePanel() {
    panel.classList.toggle("is-closed", !state.opened);
    panelSlide.to(state.opened ? 0 : panelTravel());
    handle.setAttribute("aria-label", state.opened ? "Solver Plusを閉じる" : "Solver Plusを開く");
    handle.setAttribute("aria-expanded", String(state.opened));
  }

  function beginDrag(event) {
    if (event.button !== 0) return;
    state.dragStartY = event.clientY;
    state.dragStartX = event.clientX;
    state.dragStartTop = panel.getBoundingClientRect().top;
    state.dragStartSlide = panelSlide.value;
    state.dragAxis = "";
    state.dragSample = { x: event.clientX, y: event.clientY, time: performance.now() };
    state.dragVelocity = { x: 0, y: 0 };
    panelSlide.stop();
    panelLift.jump(0);
    panel.style.top = `${state.dragStartTop}px`;
    state.dragging = false;
    handle.setPointerCapture?.(event.pointerId);
  }

  function dragPanel(event) {
    if (!handle.hasPointerCapture?.(event.pointerId)) return;
    const delta = event.clientY - state.dragStartY;
    const deltaX = event.clientX - state.dragStartX;
    if (!state.dragAxis && Math.hypot(delta, deltaX) > 4) state.dragAxis = Math.abs(deltaX) > Math.abs(delta) ? "x" : "y";
    if (state.dragAxis) state.dragging = true;
    if (!state.dragging) return;
    event.preventDefault();
    const now = performance.now();
    const elapsed = Math.max(8, now - state.dragSample.time) / 1000;
    state.dragVelocity = { x: (event.clientX - state.dragSample.x) / elapsed, y: (event.clientY - state.dragSample.y) / elapsed };
    state.dragSample = { x: event.clientX, y: event.clientY, time: now };
    if (state.dragAxis === "x") {
      panelSlide.jump(clamp(state.dragStartSlide + deltaX, 0, panelTravel()));
    } else {
      const proposed = state.dragStartTop + delta;
      const bounded = clamp(proposed, 12, Math.max(12, innerHeight - panel.offsetHeight - 12));
      panelLift.jump(bounded - state.dragStartTop + (proposed - bounded) * .12);
    }
  }

  function endDrag(event) {
    if (!handle.hasPointerCapture?.(event.pointerId)) return;
    handle.releasePointerCapture?.(event.pointerId);
    if (state.dragging) {
      state.suppressClick = event.type !== "pointercancel";
      const velocity = performance.now() - state.dragSample.time < 90 ? state.dragVelocity : { x: 0, y: 0 };
      if (state.dragAxis === "x") {
        state.opened = panelSlide.value + velocity.x * .12 < panelTravel() / 2;
        panelSlide.velocity = velocity.x;
        settlePanel();
      } else {
        const target = clamp(state.dragStartTop + panelLift.value + velocity.y * .1, 12, Math.max(12, innerHeight - panel.offsetHeight - 12));
        panelLift.velocity = velocity.y;
        panelLift.to(target - state.dragStartTop);
        void browser.storage.local.set({ panelTop: Math.round(target) });
      }
      state.dragging = false;
    } else {
      settlePanel();
    }
  }

  function clampPanel() {
    const top = clamp(panel.getBoundingClientRect().top, 12, Math.max(12, innerHeight - panel.offsetHeight - 12));
    panelLift.jump(0);
    panel.style.top = `${top}px`;
    settlePanel();
  }

  function createMotionSystem() {
    // バネの係数とアクセシビリティ設定を全操作で共有する。
    const config = { stiffness: 420, damping: 38, mass: 1, precision: .02, speed: 1 };
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    const active = new Set();
    let frame = 0;
    let previousTime = 0;
    function tick(time) {
      const dt = Math.min((time - (previousTime || time - 16)) / 1000, .032) * config.speed;
      previousTime = time;
      for (const spring of active) {
        if (reducedMotion.matches) { spring.jump(spring.target); continue; }
        const steps = Math.max(1, Math.ceil(dt / .008));
        const step = dt / steps;
        for (let i = 0; i < steps; i += 1) {
          spring.velocity += ((spring.target - spring.value) * config.stiffness - spring.velocity * config.damping) / config.mass * step;
          spring.value += spring.velocity * step;
        }
        if (Math.abs(spring.target - spring.value) < config.precision && Math.abs(spring.velocity) < .1) spring.jump(spring.target);
        else spring.render(spring.value);
      }
      frame = active.size ? requestAnimationFrame(tick) : 0;
      if (!frame) previousTime = 0;
    }
    return { config, spring(value, render) {
      const spring = { value, target: value, velocity: 0, render,
        jump(next) { active.delete(this); this.value = this.target = next; this.velocity = 0; render(next); },
        stop() { active.delete(this); this.target = this.value; },
        to(next) { this.target = next; if (reducedMotion.matches) this.jump(next); else { active.add(this); if (!frame) frame = requestAnimationFrame(tick); } }
      };
      return spring;
    } };
  }

  function installPressMotion() {
    for (const button of shadow.querySelectorAll("button")) {
      if (button === handle) continue;
      const spring = motion.spring(1, (value) => button.style.scale = String(value));
      button.addEventListener("pointerdown", (event) => {
        if (button.disabled) return;
        const rect = button.getBoundingClientRect();
        button.style.setProperty("--touch-x", `${event.clientX - rect.left}px`);
        button.style.setProperty("--touch-y", `${event.clientY - rect.top}px`);
        button.classList.add("is-pressed");
        spring.to(.98);
      });
      const release = () => { button.classList.remove("is-pressed"); spring.to(1); };
      button.addEventListener("pointerleave", release);
      button.addEventListener("pointerup", release);
      button.addEventListener("pointercancel", release);
      button.addEventListener("blur", release);
    }
  }

  function isClassiPage() {
    return location.hostname.endsWith("classi.jp") || Boolean(document.querySelector(".spen-ly-question .spen-ly-question-section"));
  }

  async function saveApiKey() {
    const value = keyInput.value.trim();
    if (!value) {
      showStatus("APIキーを入力してください", "error");
      return;
    }
    await browser.storage.local.set({ aiApiKey: value });
    settings.hidden = true;
    showStatus("APIキーをこの端末に保存しました", "success");
  }

  async function readPage() {
    if (state.busy) return;
    const startedAt = Date.now();
    const requestId = ++state.requestId;
    setBusy(true, "解答欄を展開して読み取っています…");
    output.textContent = "問題文と解答候補を読み取っています。";

    try {
      if (isClassiPage()) {
        const groups = await collectAnswerTargets();
        if (groups.length) {
          const effectiveAnswerMode = resolveAnswerMode(groups);
          showStatus(`${groups.length}件を${answerModeLabel(effectiveAnswerMode)}でAI解析中…`, "working");
          const result = await requestCompleteAiAnswers(groups, (missingCount) => {
            showStatus(`不足した${missingCount}件をAIが再確認中…`, "working");
          }, effectiveAnswerMode);
          if (requestId !== state.requestId) return;
          const records = buildAnswerRecords(groups, result.parsed);
          if (!records.length && !result.missing.length) {
            throw new Error("AIの回答を読み取り表示へ変換できませんでした。");
          }
          const missingText = result.missing
            .map((index) => formatTemplateLine(questionNumberForGroup(groups[index], index), "未取得"))
            .join("\n");
          renderTemplateOutput([formatAnswerTemplate(records), missingText].filter(Boolean).join("\n"));
          const usage = result.cached ? " · API消費なし" : usageLabel(result.usage);
          showStatus(`${records.length}/${groups.length}件を読み取り · ${answerModeLabel(effectiveAnswerMode)} · ${elapsedSeconds(startedAt)}秒${usage}`, result.missing.length ? "neutral" : "success");
          return;
        }
      }

      showStatus("ページ下端へ移動しています…", "working");
      const text = await scanPageBottomToTop((message) => showStatus(message, "working"));
      if (requestId !== state.requestId) return;
      if (text.length < 20) throw new Error("読み取れる文章が見つかりませんでした。");

      showStatus(`AIが解説中 · 送信 ${text.length.toLocaleString()}文字`, "working");
      const result = await sendAiCached("explain", `T:${document.title}\nB:${text}`);
      if (requestId !== state.requestId) return;

      output.textContent = result.text;
      showStatus(result.cached ? "読み取り完了 · API消費なし" : `読み取り完了${usageLabel(result.usage)}`, "success");
    } catch (error) {
      if (requestId !== state.requestId) return;
      output.textContent = friendlyError(error);
      showStatus("読み取りに失敗しました", "error");
    } finally {
      if (requestId === state.requestId) setBusy(false);
    }
  }

  async function scanPageBottomToTop(onProgress) {
    const originalY = scrollY;
    const collectedPages = [];
    const seen = new Set();
    const step = Math.max(420, Math.floor(innerHeight * 0.82));
    const bottom = Math.max(0, document.documentElement.scrollHeight - innerHeight);
    const positions = [];

    for (let y = bottom; y >= 0 && positions.length < 48; y -= step) positions.push(y);
    if (positions.at(-1) !== 0) positions.push(0);

    try {
      window.scrollTo({ top: bottom, behavior: "auto" });
      await wait(180);

      for (let index = 0; index < positions.length; index += 1) {
        window.scrollTo({ top: positions[index], behavior: "auto" });
        await wait(80);
        const lines = visibleTextLines().filter((line) => {
          if (seen.has(line)) return false;
          seen.add(line);
          return true;
        });
        collectedPages.push(lines);
        onProgress(`下から上へ読み取り中 · ${index + 1}/${positions.length}`);
      }
    } finally {
      window.scrollTo({ top: originalY, behavior: "auto" });
    }

    const topDownLines = collectedPages.reverse().flat();
    return compactText(topDownLines, 10000);
  }

  function visibleTextLines() {
    const lines = [];
    for (const node of textNodesInDocument(document)) {
      const parent = node.parentElement;
      if (!parent || parent.closest("script,style,noscript,svg,nav,header,footer,[aria-hidden='true'],#essential-extension-root")) continue;
      const text = normalizeText(node.nodeValue);
      if (text.length < 2) continue;
      const rect = parent.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.bottom < -2 || rect.top > innerHeight + 2) continue;
      const style = window.getComputedStyle(parent);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      lines.push(text);
    }
    return lines;
  }

  function compactText(lines, maxCharacters) {
    const candidates = lines.map((line) => normalizeText(line).slice(0, 700))
      .filter((line) => line && !/^(メニュー|閉じる|戻る|次へ|前へ|ホーム|ログアウト)$/u.test(line));
    const totalLength = candidates.reduce((sum, line) => sum + line.length + 1, 0);
    if (totalLength <= maxCharacters) return candidates.join("\n");

    const selected = [];
    const interval = Math.max(1, Math.ceil(totalLength / maxCharacters));
    let length = 0;
    for (let index = 0; index < candidates.length; index += 1) {
      const line = candidates[index];
      const important = /^(第?\d+[章節項]|問\d+|設問|問題|要点|まとめ|結論)|[。！？]$/u.test(line);
      if (!important && index % interval !== 0) continue;
      if (length + line.length + 1 > maxCharacters) continue;
      selected.push({ index, line });
      length += line.length + 1;
    }
    return selected.sort((a, b) => a.index - b.index).map((item) => item.line).join("\n");
  }

  async function answerClassiQuestions({ automatic = false } = {}) {
    if (state.busy) return;
    const startedAt = Date.now();
    const requestId = ++state.requestId;
    setBusy(true, "回答欄を探しています…");
    output.textContent = "問題文と回答欄を読み取っています。";

    try {
      const groups = await collectAnswerTargets();
      if (!groups.length) {
        if (automatic) {
          state.lastAutoAnswerKey = "";
          showStatus("Auto待機中 · 回答欄の表示を待っています", "neutral");
          return;
        }
        throw new Error(`回答欄を検出できませんでした。${answerControlDiagnostics()}`);
      }
      if (requestId !== state.requestId) return;
      if (state.answerAuto) state.lastAutoAnswerKey = currentAutoAnswerKey();

      const effectiveAnswerMode = resolveAnswerMode(groups);
      showStatus(`${groups.length}問を${answerModeLabel(effectiveAnswerMode)}でAI回答中…`, "working");
      const result = await requestCompleteAiAnswers(groups, (missingCount) => {
        showStatus(`不足した${missingCount}件をAIが再確認中…`, "working");
      }, effectiveAnswerMode);
      if (requestId !== state.requestId) return;

      const records = [];
      const failures = result.missing.map((index) => ({
        number: questionNumberForGroup(groups[index], index),
        message: "AI回答を取得できませんでした"
      }));
      for (const answer of result.parsed.a || []) {
        const group = groups[Number(answer.q)];
        if (!group) continue;
        try {
          const normalizedAnswer = normalizeAiAnswer(answer);
          const applied = await applyAnswer(group, normalizedAnswer);
          records.push(createAnswerRecord(group, Number(answer.q), normalizedAnswer, applied));
        } catch (error) {
          failures.push({
            number: questionNumberForGroup(group, Number(answer.q)),
            message: error.message
          });
        }
      }
      if (!records.length && !failures.length) {
        const failureMessages = failures.map((failure) => `${failure.number}: ${failure.message}`).join("\n");
        throw new Error(failureMessages || "AIの回答を回答欄へ反映できませんでした。");
      }
      const failureText = failures
        .map((failure) => formatTemplateLine(failure.number, `未反映: ${failure.message}`))
        .join("\n");
      renderTemplateOutput([formatAnswerTemplate(records), failureText].filter(Boolean).join("\n"));
      const usage = result.cached ? " · API消費なし" : usageLabel(result.usage);
      showStatus(`${records.length}/${groups.length}問に回答 · ${answerModeLabel(effectiveAnswerMode)} · ${elapsedSeconds(startedAt)}秒${usage}`, failures.length ? "neutral" : "success");
    } catch (error) {
      output.textContent = friendlyError(error);
      showStatus("自動回答に失敗しました", "error");
    } finally {
      if (requestId === state.requestId) setBusy(false);
    }
  }

  async function collectAnswerTargets() {
    await waitForQuestionDomStable();
    const targets = [];
    const usedControls = new Set();
    collectClassiTrainingSingleChoices(targets, usedControls);
    collectClassiTrainingOrderedChoices(targets, usedControls);
    collectClassiImageSelectors(targets, usedControls);
    collectClassiTextInputs(targets, usedControls);
    collectClassiMultiChoices(targets, usedControls);
    collectNativeChoices(targets, usedControls);
    collectNativeSelects(targets, usedControls);
    const hasMappedTrainingForm = queryAllDocuments(
      "tui-answer-form tui-single-select-form, tui-answer-form tui-multiple-select-ordered-form"
    ).length > 0;
    if (!hasMappedTrainingForm) await collectCustomSelects(targets, usedControls);
    collectTextAnswers(targets, usedControls);
    const seenControls = new Set();
    return targets.filter((target) => {
      if (target.question.length < 2) return false;
      const identity = target.control || target.trigger || target.options[0]?.input || target.options[0]?.element;
      if (identity && seenControls.has(identity)) return false;
      if (identity) seenControls.add(identity);
      return true;
    }).sort(compareTargetPosition).slice(0, 80);
  }

  function collectClassiTrainingSingleChoices(targets, usedControls) {
    const forms = queryAllDocuments("tui-answer-form tui-single-select-form");
    for (const form of forms) {
      const layout = form.closest("app-question-answer-layout");
      const questionContent = layout?.querySelector("tui-question-content");
      if (!questionContent) continue;

      const section = questionContent.closest("tui-section-question");
      const title = normalizeText(section?.querySelector(":scope > .title")?.textContent);
      const instruction = normalizeText(section?.querySelector(":scope > tui-rich-text")?.textContent);
      const questionNumber = normalizeText(questionContent.querySelector(":scope > .question-number")?.textContent);
      const body = normalizeText(questionContent.querySelector(":scope > tui-rich-text")?.textContent);
      const question = normalizeText([title, instruction, questionNumber, body].filter(Boolean).join(" ")).slice(0, 2400);
      const displayedOptions = [...questionContent.querySelectorAll("tui-answer-options .answer-option")]
        .map((option) => normalizeText(option.querySelector("tui-rich-text")?.textContent || option.textContent))
        .filter(Boolean);
      const inputs = [...form.querySelectorAll("input[type='radio']")]
        .filter((input) => !input.disabled && !usedControls.has(input));
      if (question.length < 2 || displayedOptions.length < 2 || inputs.length !== displayedOptions.length) continue;

      const options = inputs.map((input, index) => ({
        input,
        label: input.closest("label"),
        text: displayedOptions[index]
      }));
      inputs.forEach((input) => usedControls.add(input));
      targets.push({
        kind: "single",
        controlType: "native-choice",
        container: form,
        options,
        question,
        displayQuestion: body
      });
    }
  }

  function collectClassiTrainingOrderedChoices(targets, usedControls) {
    const forms = queryAllDocuments("tui-answer-form tui-multiple-select-ordered-form");
    for (const form of forms) {
      const layout = form.closest("app-question-answer-layout");
      const questionContent = layout?.querySelector("tui-question-content");
      if (!questionContent) continue;

      const section = questionContent.closest("tui-section-question");
      const title = normalizeText(section?.querySelector(":scope > .title")?.textContent);
      const instruction = normalizeText(section?.querySelector(":scope > tui-rich-text")?.textContent);
      const questionNumber = normalizeText(questionContent.querySelector(":scope > .question-number")?.textContent);
      const body = normalizeText(questionContent.querySelector(":scope > tui-rich-text")?.textContent);
      const question = normalizeText([title, instruction, questionNumber, body].filter(Boolean).join(" ")).slice(0, 2400);
      const displayedOptions = [...questionContent.querySelectorAll("tui-answer-options .answer-option")]
        .map((option) => normalizeText(option.querySelector("tui-rich-text")?.textContent || option.textContent))
        .filter(Boolean);
      if (question.length < 2 || displayedOptions.length < 2) continue;

      for (const blankGroup of form.querySelectorAll(".blank-answer-options")) {
        const inputs = [...blankGroup.querySelectorAll("input[type='radio']")]
          .filter((input) => !input.disabled && !usedControls.has(input));
        if (inputs.length < 2 || inputs.length !== displayedOptions.length) continue;
        const options = inputs.map((input, index) => ({
          input,
          label: input.closest("label"),
          text: displayedOptions[index]
        }));
        inputs.forEach((input) => usedControls.add(input));
        targets.push({
          kind: "single",
          controlType: "native-choice",
          container: blankGroup,
          options,
          question,
          displayQuestion: body,
          marker: normalizeText(blankGroup.querySelector(":scope > .blank-symbol")?.textContent)
        });
      }
    }
  }

  function collectClassiImageSelectors(targets, usedControls) {
    const selectors = queryAllDocuments(".spen-ly-question-section .question-selector image-selector");
    for (const selector of selectors) {
      const trigger = selector.querySelector(".image-select-label");
      const container = selector.closest(".spen-ly-question-section");
      if (!trigger || !container || usedControls.has(trigger)) continue;
      const options = [...selector.querySelectorAll(".image-select-box .option-list > li")]
        .filter((element) => !/^(選択してください|選んでください)$/u.test(normalizeText(element.textContent)))
        .map((element) => ({ element, text: normalizeText(element.textContent) }))
        .filter((option) => option.text);
      if (options.length < 2) continue;
      const answerRow = selector.closest(".answer-selector");
      const marker = normalizeText(answerRow?.querySelector(":scope > .label-text")?.textContent);
      usedControls.add(selector);
      usedControls.add(trigger);
      targets.push({
        kind: "single",
        controlType: "classi-image-select",
        trigger,
        container,
        options,
        question: extractClassiQuestion(container),
        displayQuestion: extractClassiBody(container),
        marker
      });
    }
  }

  function collectClassiTextInputs(targets, usedControls) {
    const controls = queryAllDocuments(".spen-ly-question-section fill-in-text .question-selector input.spen-mod-input-text");
    for (const control of controls) {
      if (control.disabled || control.readOnly || usedControls.has(control)) continue;
      const container = control.closest(".spen-ly-question-section");
      const answerRow = control.closest(".answer-selector");
      if (!container) continue;
      usedControls.add(control);
      targets.push({
        kind: "text",
        controlType: "text",
        control,
        container,
        options: [],
        question: extractClassiQuestion(container),
        displayQuestion: extractClassiBody(container),
        marker: normalizeText(answerRow?.querySelector(":scope > .label-text")?.textContent)
      });
    }
  }

  function collectClassiMultiChoices(targets, usedControls) {
    const containers = queryAllDocuments(".spen-ly-question-section multi-select .question-selector");
    for (const choiceContainer of containers) {
      const section = choiceContainer.closest(".spen-ly-question-section");
      const inputs = [...choiceContainer.querySelectorAll("label.answer-selector input[type='checkbox']")]
        .filter((input) => !input.disabled && !usedControls.has(input));
      if (!section || inputs.length < 2) continue;
      const options = inputs.map((input) => {
        const label = input.closest("label.answer-selector");
        return { input, label, text: normalizeText(label?.textContent || input.value) };
      }).filter((option) => option.text);
      if (options.length < 2) continue;
      inputs.forEach((input) => usedControls.add(input));
      targets.push({
        kind: "multiple",
        controlType: "native-choice",
        container: choiceContainer,
        options,
        question: extractClassiQuestion(section),
        displayQuestion: extractClassiBody(section)
      });
    }
  }

  function extractClassiQuestion(container) {
    const page = container.closest(".spen-ly-question");
    const instruction = normalizeText(page?.querySelector(".question-body")?.textContent);
    const heading = normalizeText(container.querySelector(".spen-mod-heading.lv-3 .heading-text")?.textContent);
    const body = extractClassiBody(container);
    return normalizeText([instruction, heading, body].filter(Boolean).join(" ")).slice(0, 2400) || normalizeText(document.title);
  }

  function extractClassiBody(container) {
    return normalizeText(container.querySelector(".section-body")?.textContent).slice(0, 1800);
  }

  function compareTargetPosition(first, second) {
    const firstAnchor = first.container || first.control || first.trigger;
    const secondAnchor = second.container || second.control || second.trigger;
    if (!firstAnchor || !secondAnchor || firstAnchor.ownerDocument !== secondAnchor.ownerDocument || firstAnchor === secondAnchor) return 0;
    const position = firstAnchor.compareDocumentPosition(secondAnchor);
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  }

  function collectNativeChoices(targets, usedControls) {
    const inputs = queryAllDocuments("input[type='radio'], input[type='checkbox']")
      .filter(isUsableControl);
    const grouped = new Map();

    for (const input of inputs) {
      const container = findChoiceContainer(input);
      if (!container) continue;
      if (!grouped.has(container)) grouped.set(container, { container, inputs: [] });
      grouped.get(container).inputs.push(input);
    }

    for (const group of grouped.values()) {
      const groupInputs = group.inputs.length >= 2
        ? group.inputs
        : [...group.container.querySelectorAll("input[type='radio'], input[type='checkbox']")].filter(isUsableControl);
      if (groupInputs.length < 2 || groupInputs.length > 20 || groupInputs.some((input) => usedControls.has(input))) continue;
      const options = groupInputs.map((input) => {
        const label = findLabel(input);
        return { input, label, text: optionText(input, label) };
      });
      if (new Set(options.map((option) => option.text)).size < 2) continue;
      groupInputs.forEach((input) => usedControls.add(input));
      targets.push({
        kind: groupInputs[0].type === "radio" ? "single" : "multiple",
        controlType: "native-choice",
        container: group.container,
        options,
        question: extractQuestion(group.container, options.map((option) => option.text))
      });
    }
  }

  function collectNativeSelects(targets, usedControls) {
    for (const select of queryAllDocuments("select")) {
      if (!isCandidateSelect(select) || usedControls.has(select)) continue;
      const options = [...select.options]
        .filter((option) => !option.disabled && normalizeText(option.textContent) && !/選択してください|選んでください/u.test(option.textContent))
        .map((option) => ({ element: option, text: normalizeText(option.textContent) }));
      if (options.length < 2) continue;
      const proxy = findVisibleSelectProxy(select);
      const contextControl = proxy || nearestVisibleAncestor(select) || select;
      const container = findAnswerContainer(contextControl, 1);
      const question = extractQuestionForControl(contextControl, container, options.map((option) => option.text));
      if (!looksLikeQuestionContext(container, select, question)) continue;
      usedControls.add(select);
      if (proxy) usedControls.add(proxy);
      targets.push({
        kind: select.multiple ? "multiple" : "single",
        controlType: "native-select",
        control: select,
        proxy,
        container,
        options,
        question
      });
    }
  }

  async function collectCustomSelects(targets, usedControls) {
    const candidates = findCustomSelectCandidates(usedControls);

    for (const trigger of candidates.slice(0, 20)) {
      const ownerDocument = trigger.ownerDocument;
      let popup = findOwnedListbox(trigger);
      let optionElements = popup ? paintedOptionElements(popup) : nearbyOptionCluster(trigger);
      if (uniqueOptions(optionElements).length < 2) {
        const before = new Set(paintedOptionElements(ownerDocument));
        trigger.click();
        popup = findOwnedListbox(trigger);
        optionElements = await waitForCustomOptions(trigger, popup, before);
      }
      const options = uniqueOptions(optionElements);
      if (options.length >= 2) {
        const container = findAnswerContainer(trigger, 1);
        const isMultiple = trigger.getAttribute("aria-multiselectable") === "true"
          || popup?.getAttribute("aria-multiselectable") === "true"
          || /複数|すべて|当てはまる/u.test(normalizeText(container?.innerText));
        targets.push({
          kind: isMultiple ? "multiple" : "single",
          controlType: "custom-select",
          trigger,
          container,
          options,
          question: extractQuestionForControl(trigger, container, options.map((option) => option.text))
        });
        usedControls.add(trigger);
      }
      await closeCustomSelect(trigger, optionElements);
    }
  }

  function collectTextAnswers(targets, usedControls) {
    const selector = "textarea, input:not([type]), input[type='text'], [contenteditable='true'], [role='textbox']";
    for (const control of queryAllDocuments(selector)) {
      if (!isUsableControl(control) || usedControls.has(control) || isNonAnswerTextControl(control) || !isWritableTextControl(control)) continue;
      const container = findAnswerContainer(control, 1);
      const marker = findAnswerMarker(control);
      if (!hasAnswerHeadingAbove(control) && !/入力してください/u.test(control.placeholder || "")) continue;
      const question = extractQuestionForControl(control, container, []);
      if (!looksLikeQuestionContext(container, control, question)) continue;
      usedControls.add(control);
      targets.push({ kind: "text", controlType: "text", control, container, options: [], question, marker });
    }
  }

  async function applyAnswer(group, answer) {
    if (group.controlType === "text") {
      const value = normalizeText(answer.answer);
      if (!value) throw new Error("記述回答が空です");
      setTextControlValue(group.control, value);
      highlightElement(group.control);
      return value;
    }

    const indexes = [...new Set((answer.choices || []).map(Number))]
      .filter((index) => Number.isInteger(index) && index >= 0 && index < group.options.length);
    if (!indexes.length) throw new Error("選択候補が空です");
    if (group.kind === "single" && indexes.length > 1) indexes.splice(1);

    if (group.controlType === "native-choice") {
      for (const index of indexes) {
        const option = group.options[index];
        if (!option.input.checked) option.input.click();
        highlightElement(option.label || option.input);
      }
    } else if (group.controlType === "native-select") {
      if (!group.control.multiple) {
        const selectedOption = group.options[indexes[0]];
        const ownerWindow = group.control.ownerDocument.defaultView;
        const valueSetter = Object.getOwnPropertyDescriptor(ownerWindow.HTMLSelectElement.prototype, "value")?.set;
        if (valueSetter) valueSetter.call(group.control, selectedOption.element.value);
        else group.control.value = selectedOption.element.value;
      } else {
        group.options.forEach((option, index) => { option.element.selected = indexes.includes(index); });
      }
      dispatchFormEvents(group.control);
      highlightElement(group.proxy || group.control);
    } else if (group.controlType === "classi-image-select") {
      group.options[indexes[0]].element.click();
      await wait(30);
      highlightElement(group.trigger);
    } else if (group.controlType === "custom-select") {
      await applyCustomSelect(group, indexes);
      highlightElement(group.trigger);
    }

    return indexes.map((index) => group.options[index].text).join(" / ");
  }

  async function applyCustomSelect(group, indexes) {
    let lastOptions = [];
    for (const index of indexes) {
      const alreadyOpen = group.trigger.getAttribute("aria-expanded") === "true" || lastOptions.some((option) => isElementPainted(option.element));
      if (!alreadyOpen) {
        group.trigger.click();
      }
      const popup = findOwnedListbox(group.trigger);
      const expectedText = group.options[index].text;
      const liveOptions = await waitForMatchingOptions(group.trigger, popup, expectedText);
      lastOptions = liveOptions;
      const option = liveOptions.find((item) => item.text === expectedText)
        || liveOptions.find((item) => item.text.includes(expectedText) || expectedText.includes(item.text));
      if (!option) throw new Error(`「${expectedText}」を展開欄で見つけられません`);
      option.element.click();
      await wait(50);
    }
    await closeCustomSelect(group.trigger, lastOptions.map((option) => option.element));
  }

  function setTextControlValue(control, value) {
    const ownerWindow = control.ownerDocument.defaultView;
    control.focus();
    if (control.isContentEditable) {
      control.textContent = value;
      control.dispatchEvent(new ownerWindow.InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    } else {
      const prototype = control.tagName === "TEXTAREA" ? ownerWindow.HTMLTextAreaElement.prototype : ownerWindow.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) setter.call(control, value);
      else control.value = value;
      dispatchFormEvents(control);
    }
    control.blur();
  }

  function dispatchFormEvents(control) {
    const EventConstructor = control.ownerDocument.defaultView.Event;
    control.dispatchEvent(new EventConstructor("input", { bubbles: true }));
    control.dispatchEvent(new EventConstructor("change", { bubbles: true }));
  }

  function findLabel(input) {
    const root = input.getRootNode();
    return input.closest("label") || (input.id ? root.querySelector?.(`label[for='${CSS.escape(input.id)}']`) || queryAllDeep(input.ownerDocument, `label[for='${CSS.escape(input.id)}']`)[0] : null);
  }

  function optionText(input, label) {
    return normalizeText(label?.innerText || input.getAttribute("aria-label") || input.parentElement?.innerText || input.value || "選択肢");
  }

  function extractQuestion(container, optionTexts) {
    const chunks = [];
    if (container) chunks.push(normalizeText(container.innerText || container.textContent));
    let sibling = container?.previousElementSibling;
    for (let count = 0; sibling && count < 3 && chunks.join(" ").length < 1500; count += 1, sibling = sibling.previousElementSibling) {
      const text = normalizeText(sibling.innerText || sibling.textContent);
      if (text) chunks.unshift(text);
    }
    let question = chunks.join(" ");
    for (const optionTextValue of optionTexts) question = question.replaceAll(optionTextValue, " ");
    return normalizeText(question)
      .replace(/^(解答|回答)\s*/u, "")
      .replace(/選択してください[。.]?|入力してください[。.]?/gu, " ")
      .slice(0, 2400) || normalizeText(document.title);
  }

  function extractQuestionForControl(control, container, optionTexts) {
    const fallback = extractQuestion(container, optionTexts);
    const ownerDocument = control.ownerDocument;
    const controlRect = control.getBoundingClientRect();
    const lines = [];
    for (const node of textNodesInDocument(ownerDocument)) {
      const parent = node.parentElement;
      if (!parent || parent.closest("script,style,noscript,svg,nav,header,footer,#essential-extension-root,[aria-hidden='true']")) continue;
      const text = normalizeText(node.nodeValue);
      if (!text || text.length > 600 || optionTexts.includes(text)) continue;
      if (/^(解答|回答|選択してください|ファイルを添付する)$/u.test(text)) continue;
      const rect = parent.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.bottom > controlRect.top + 8 || rect.bottom < controlRect.top - 1800) continue;
      const style = ownerDocument.defaultView.getComputedStyle(parent);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      lines.push({ text, top: rect.top, left: rect.left });
    }

    lines.sort((a, b) => a.top - b.top || a.left - b.left);
    const uniqueLines = lines.filter((line, index, all) => all.findIndex((item) => item.text === line.text) === index);
    let sectionIndex = -1;
    for (let index = 0; index < uniqueLines.length; index += 1) {
      if (/^(?:設問|問)\s*\d+/u.test(uniqueLines[index].text)) sectionIndex = index;
    }

    const sectionLines = sectionIndex >= 0 ? uniqueLines.slice(sectionIndex) : uniqueLines.slice(-8);
    const instructionCandidates = (sectionIndex >= 0 ? uniqueLines.slice(0, sectionIndex) : uniqueLines)
      .filter((line) => /(次の|最も|正しい|適当).*(選|答)|選びなさい|答えなさい/u.test(line.text));
    const instruction = instructionCandidates.at(-1)?.text || "";
    const spatial = normalizeText([instruction, ...sectionLines.map((line) => line.text)].filter(Boolean).join(" "));
    return spatial.length >= 12 ? spatial.slice(0, 2400) : fallback;
  }

  function findAnswerContainer(control, minimumControls) {
    let best = null;
    const ownerBody = control.ownerDocument.body;
    for (let current = control.parentElement, depth = 0; current && depth < 9; current = current.parentElement, depth += 1) {
      if (current === ownerBody || current.id === "essential-extension-root") break;
      const controlCount = current.querySelectorAll("input,textarea,select,[contenteditable='true'],[role='combobox']").length;
      const textLength = normalizeText(current.innerText || current.textContent).length;
      if (!best && controlCount >= minimumControls && controlCount <= 20 && textLength >= 4 && textLength <= 6000) best = current;
      if (/(question|mondai|problem|answer|kaitou|設問|問題|回答|解答)/iu.test(`${current.id} ${current.className}`)) return current;
      if (controlCount > 20 || textLength > 6000) break;
    }
    return best || control.parentElement;
  }

  function findChoiceContainer(input) {
    let current = input.parentElement;
    let best = null;
    for (let depth = 0; current && depth < 9; depth += 1, current = current.parentElement) {
      const count = current.querySelectorAll("input[type='radio'], input[type='checkbox']").length;
      if (!best && count >= 2 && count <= 20 && normalizeText(current.innerText).length <= 6000) best = current;
      if (best && /(question|mondai|problem|answer|kaitou|設問|問題|回答|解答)/iu.test(`${current.id} ${current.className}`)) return current;
      if (count > 20) break;
    }
    return best;
  }

  function isUsableControl(element) {
    if (!element || element.disabled || element.closest("#essential-extension-root,[aria-hidden='true']")) return false;
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  }

  function isCandidateSelect(select) {
    if (!select || select.disabled || select.closest("#essential-extension-root")) return false;
    if (select.options.length < 2) return false;
    if (isUsableControl(select)) return true;
    return Boolean(findVisibleSelectProxy(select) || nearestVisibleAncestor(select));
  }

  function findVisibleSelectProxy(select) {
    const selectors = "button,[role='combobox'],[aria-haspopup='listbox'],[class*='select'],[class*='Select'],[class*='dropdown'],[class*='Dropdown']";
    let current = select.parentElement;
    for (let depth = 0; current && depth < 5; depth += 1, current = current.parentElement) {
      const candidates = [...current.querySelectorAll(selectors)]
        .filter((element) => element !== select && !element.contains(select) && isUsableControl(element));
      const preferred = candidates.find((element) => /選択してください|選んでください/u.test(normalizeText(element.innerText || element.textContent)));
      if (preferred) return preferred;
      if (candidates.length === 1) return candidates[0];
    }
    return null;
  }

  function nearestVisibleAncestor(element) {
    for (let current = element.parentElement, depth = 0; current && depth < 5; depth += 1, current = current.parentElement) {
      if (current !== current.ownerDocument.body && isUsableControl(current)) return current;
    }
    return null;
  }

  function accessibleDocuments() {
    const documents = [];
    const visit = (currentDocument) => {
      if (!currentDocument?.body || documents.includes(currentDocument)) return;
      documents.push(currentDocument);
      for (const frame of queryAllDeep(currentDocument, "iframe,frame")) {
        try {
          if (frame.contentDocument) visit(frame.contentDocument);
        } catch {
          // 異なる生成元のフレームはWebExtensionの権限制約に従って除外する。
        }
      }
    };
    visit(document);
    return documents;
  }

  function queryAllDocuments(selector) {
    return accessibleDocuments().flatMap((currentDocument) => queryAllDeep(currentDocument, selector));
  }

  function openDomRoots(root) {
    const roots = [];
    const visit = (currentRoot) => {
      if (!currentRoot || roots.includes(currentRoot)) return;
      roots.push(currentRoot);
      for (const element of currentRoot.querySelectorAll?.("*") || []) {
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(root);
    return roots;
  }

  function queryAllDeep(root, selector) {
    return openDomRoots(root).flatMap((currentRoot) => [...(currentRoot.querySelectorAll?.(selector) || [])]);
  }

  function textNodesInDocument(currentDocument) {
    const nodes = [];
    for (const root of openDomRoots(currentDocument)) {
      const walker = currentDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) nodes.push(node);
    }
    return nodes;
  }

  function answerControlDiagnostics() {
    const documents = accessibleDocuments();
    const selectCount = documents.reduce((sum, currentDocument) => sum + queryAllDeep(currentDocument, "select").length, 0);
    const comboCount = findCustomSelectCandidates(new Set()).length;
    const frameCount = documents.reduce((sum, currentDocument) => sum + queryAllDeep(currentDocument, "iframe,frame").length, 0);
    const shadowCount = documents.reduce((sum, currentDocument) => sum + Math.max(0, openDomRoots(currentDocument).length - 1), 0);
    return `検出情報: select ${selectCount}件、展開欄 ${comboCount}件、frame ${frameCount}件、shadow ${shadowCount}件。問題を表示した状態で再度お試しください。`;
  }

  function isNonAnswerTextControl(control) {
    const identity = `${control.type || ""} ${control.name || ""} ${control.id || ""} ${control.placeholder || ""} ${control.getAttribute("aria-label") || ""}`;
    return /search|検索|ユーザー|user|name|氏名|メール|email|password|パスワード|ログイン|login|filter|絞り込/u.test(identity);
  }

  function isWritableTextControl(control) {
    if (control.readOnly || control.getAttribute("aria-readonly") === "true") return false;
    if (control.hasAttribute("contenteditable") && control.getAttribute("contenteditable") === "false") return false;
    return true;
  }

  function findAnswerMarker(control) {
    const directLabel = normalizeText(findLabel(control)?.innerText || control.getAttribute("aria-label"));
    if (/^[ア-ンA-Z]$/u.test(directLabel)) return directLabel;

    const ownerDocument = control.ownerDocument;
    const controlRect = control.getBoundingClientRect();
    const candidates = [];
    for (const node of textNodesInDocument(ownerDocument)) {
      const text = normalizeText(node.nodeValue);
      if (!/^[ア-ンA-Z]$/u.test(text)) continue;
      const parent = node.parentElement;
      if (!parent || !isUsableControl(parent)) continue;
      const rect = parent.getBoundingClientRect();
      const verticalDistance = Math.abs((rect.top + rect.bottom) / 2 - (controlRect.top + controlRect.bottom) / 2);
      const horizontalDistance = controlRect.left - rect.right;
      if (verticalDistance <= Math.max(18, controlRect.height) && horizontalDistance >= -8 && horizontalDistance <= 160) {
        candidates.push({ text, distance: verticalDistance + Math.abs(horizontalDistance) });
      }
    }
    return candidates.sort((a, b) => a.distance - b.distance)[0]?.text || "";
  }

  function hasAnswerHeadingAbove(control) {
    const ownerDocument = control.ownerDocument;
    const controlRect = control.getBoundingClientRect();
    for (const node of textNodesInDocument(ownerDocument)) {
      if (!/^(解答|回答)$/u.test(normalizeText(node.nodeValue))) continue;
      const rect = node.parentElement?.getBoundingClientRect();
      if (rect && rect.bottom <= controlRect.top + 6 && controlRect.top - rect.bottom <= 900) return true;
    }
    return false;
  }

  function looksLikeQuestionContext(container, control, question) {
    const identity = `${container?.id || ""} ${container?.className || ""} ${control.name || ""} ${control.id || ""} ${control.placeholder || ""}`;
    return /問|設問|問題|解答|回答|答え|記述|作文|入力|question|problem|answer|response|essay|description/iu.test(`${question} ${identity}`);
  }

  function findCustomSelectCandidates(usedControls) {
    const rawCandidates = queryAllDocuments("[role='combobox'],[aria-haspopup='listbox'],button,[role='button'],[tabindex],input,a,[class*='select'],[class*='Select'],[class*='dropdown'],[class*='Dropdown']");
    for (const currentDocument of accessibleDocuments()) {
      for (const node of textNodesInDocument(currentDocument)) {
        if (!/^(選択してください|選んでください)[▼▽⌄⌃]?$/u.test(normalizeText(node.nodeValue))) continue;
        const clickable = node.parentElement?.closest("button,[role='button'],[tabindex],a,[class*='select'],[class*='Select'],[class*='dropdown'],[class*='Dropdown']") || node.parentElement;
        if (clickable) rawCandidates.push(clickable);
      }
    }

    const usableCandidates = [...new Set(rawCandidates)]
      .filter((element) => isUsableControl(element) && !usedControls.has(element))
      .filter((element) => ![...usedControls].some((control) => element.contains(control) || control.contains?.(element)));
    const explicitCandidates = usableCandidates.filter(isExplicitCustomSelect);
    const peerCandidates = [];
    for (const explicitCandidate of explicitCandidates) {
      let current = explicitCandidate.parentElement;
      for (let depth = 0; current && depth < 3; depth += 1, current = current.parentElement) {
        peerCandidates.push(...current.querySelectorAll(explicitCandidate.tagName.toLowerCase()));
      }
    }
    const candidatePool = [...new Set([...usableCandidates, ...peerCandidates])]
      .filter((element) => isUsableControl(element) && !usedControls.has(element))
      .filter((element) => ![...usedControls].some((control) => element.contains(control) || control.contains?.(element)));
    const learnedSignatures = new Set(explicitCandidates.map(customControlSignature).filter(Boolean));
    const selectedCandidates = candidatePool.filter((element) => {
      const signature = customControlSignature(element);
      const text = normalizeText(element.value || element.innerText || element.textContent);
      return signature && learnedSignatures.has(signature) && text.length >= 1 && text.length <= 240 && hasAnswerHeadingAbove(element);
    });
    const raw = [...new Set([...explicitCandidates, ...selectedCandidates])];
    return raw.filter((element) => !raw.some((other) => other !== element && element.contains(other)));
  }

  function isExplicitCustomSelect(element) {
    const text = normalizeText(element.value || element.innerText || element.textContent || element.getAttribute("aria-label"));
    return element.hasAttribute("aria-haspopup") || element.getAttribute("role") === "combobox" || /^(選択してください|選んでください)[▼▽⌄⌃]?$/u.test(text);
  }

  function customControlSignature(element) {
    const className = normalizeText(typeof element.className === "string" ? element.className : "");
    const parentClassName = normalizeText(typeof element.parentElement?.className === "string" ? element.parentElement.className : "");
    const role = element.getAttribute("role") || "";
    if (!className && !parentClassName && !role) return "";
    return `${element.tagName}|${role}|${className}|${element.parentElement?.tagName || ""}|${parentClassName}`;
  }

  function visibleOptionElements(root = document) {
    const selector = "option,[role='option'],[role='menuitem'],[role='menuitemradio'],[role='listbox'] > *,[role='menu'] [role='menuitemcheckbox'],[class*='option'],[class*='Option'],[data-value],[data-option-index],li,a,div,span";
    return queryAllDeep(root, selector)
      .filter((element) => !(element.matches("div,span") && element.childElementCount > 0))
      .filter((element) => isUsableControl(element) && normalizeText(element.innerText || element.textContent));
  }

  function paintedOptionElements(root = document) {
    return visibleOptionElements(root).filter(isElementPainted);
  }

  function isElementPainted(element) {
    if (!isUsableControl(element)) return false;
    const ownerDocument = element.ownerDocument;
    if (typeof ownerDocument.elementFromPoint !== "function") return true;
    const ownerWindow = ownerDocument.defaultView;
    const rect = element.getBoundingClientRect();
    const x = Math.min(ownerWindow.innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
    const y = Math.min(ownerWindow.innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
    if (x < 0 || y < 0 || x >= ownerWindow.innerWidth || y >= ownerWindow.innerHeight) return false;
    const hit = ownerDocument.elementFromPoint(x, y);
    return Boolean(hit && (hit === element || element.contains(hit) || hit.contains(element)));
  }

  function nearbyOptionCluster(trigger) {
    const triggerRect = trigger.getBoundingClientRect();
    const candidates = paintedOptionElements(trigger.ownerDocument).filter((element) => {
      if (trigger.contains(element) || element.contains(trigger)) return false;
      const rect = element.getBoundingClientRect();
      const horizontalGap = rect.left > triggerRect.right
        ? rect.left - triggerRect.right
        : triggerRect.left > rect.right ? triggerRect.left - rect.right : 0;
      const verticalGap = rect.top > triggerRect.bottom
        ? rect.top - triggerRect.bottom
        : triggerRect.top > rect.bottom ? triggerRect.top - rect.bottom : 0;
      return horizontalGap <= 260 && verticalGap <= 480;
    });

    const clusters = new Map();
    for (const element of candidates) {
      let current = element.parentElement;
      for (let depth = 0; current && depth < 4; depth += 1, current = current.parentElement) {
        if (current === trigger.ownerDocument.body || current.id === "essential-extension-root" || current.contains(trigger)) break;
        if (!clusters.has(current)) clusters.set(current, new Set());
        clusters.get(current).add(element);
      }
    }

    return [...clusters.entries()]
      .map(([container, elements]) => ({ container, elements: [...elements], options: uniqueOptions([...elements]) }))
      .filter((cluster) => cluster.options.length >= 2 && cluster.options.length <= 20)
      .sort((a, b) => rectDistance(triggerRect, a.container.getBoundingClientRect()) - rectDistance(triggerRect, b.container.getBoundingClientRect()))[0]
      ?.options.map((option) => option.element) || [];
  }

  function rectDistance(first, second) {
    const horizontalGap = second.left > first.right
      ? second.left - first.right
      : first.left > second.right ? first.left - second.right : 0;
    const verticalGap = second.top > first.bottom
      ? second.top - first.bottom
      : first.top > second.bottom ? first.top - second.bottom : 0;
    return horizontalGap + verticalGap;
  }

  function uniqueOptions(elements) {
    const optionsByText = new Map();
    for (const element of elements) {
      const text = normalizeText(element.innerText || element.textContent);
      if (!text || text.length > 500 || /^(選択してください|選んでください)$/u.test(text)) continue;
      const current = optionsByText.get(text);
      if (!current || choiceElementScore(element) > choiceElementScore(current.element)) optionsByText.set(text, { element, text });
    }
    return [...optionsByText.values()];
  }

  function choiceElementScore(element) {
    if (element.matches("[role='option'],a,button,[data-value],[data-option-index]")) return 3;
    if (element.matches("li")) return 2;
    return 1;
  }

  async function waitForCustomOptions(trigger, initialPopup, before) {
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const popup = findOwnedListbox(trigger) || initialPopup;
      let elements = popup
        ? paintedOptionElements(popup)
        : paintedOptionElements(trigger.ownerDocument).filter((element) => !before.has(element));
      if (uniqueOptions(elements).length < 2) elements = nearbyOptionCluster(trigger);
      if (uniqueOptions(elements).length >= 2) return elements;
      await wait(50);
    }
    return [];
  }

  async function waitForMatchingOptions(trigger, initialPopup, expectedText) {
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const popup = findOwnedListbox(trigger) || initialPopup;
      const elements = popup ? paintedOptionElements(popup) : nearbyOptionCluster(trigger);
      const options = uniqueOptions(elements);
      if (options.some((option) => option.text === expectedText || option.text.includes(expectedText) || expectedText.includes(option.text))) return options;
      await wait(50);
    }
    return [];
  }

  function findOwnedListbox(trigger) {
    const ownerDocument = trigger.ownerDocument;
    const ownedId = trigger.getAttribute("aria-controls") || trigger.getAttribute("aria-owns");
    if (ownedId) {
      const owned = queryAllDeep(ownerDocument, `#${CSS.escape(ownedId)}`)[0];
      if (owned && isUsableControl(owned)) return owned;
    }
    const triggerRect = trigger.getBoundingClientRect();
    return queryAllDeep(ownerDocument, "[role='listbox'],[role='menu']")
      .filter(isElementPainted)
      .sort((a, b) => rectDistance(triggerRect, a.getBoundingClientRect()) - rectDistance(triggerRect, b.getBoundingClientRect()))[0] || null;
  }

  async function closeCustomSelect(trigger, knownOptionElements = []) {
    const KeyboardEventConstructor = trigger.ownerDocument.defaultView.KeyboardEvent;
    const eventOptions = { key: "Escape", code: "Escape", bubbles: true };
    trigger.ownerDocument.activeElement?.dispatchEvent(new KeyboardEventConstructor("keydown", eventOptions));
    trigger.dispatchEvent(new KeyboardEventConstructor("keydown", eventOptions));
    trigger.ownerDocument.dispatchEvent(new KeyboardEventConstructor("keydown", eventOptions));
    await wait(25);
    const popup = findOwnedListbox(trigger);
    const stillOpen = trigger.getAttribute("aria-expanded") === "true"
      || knownOptionElements.some(isElementPainted)
      || (popup && uniqueOptions(paintedOptionElements(popup)).length >= 2)
      || uniqueOptions(nearbyOptionCluster(trigger)).length >= 2;
    if (stillOpen) {
      trigger.click();
      await wait(25);
    }
  }

  function highlightElement(element) {
    if (!element) return;
    element.dataset.essentialPicked = "true";
    element.style.setProperty("outline", "2px solid rgba(103, 117, 235, .62)", "important");
    element.style.setProperty("outline-offset", "3px", "important");
    element.style.setProperty("border-radius", "7px", "important");
  }

  function parseJsonResponse(text) {
    const cleaned = text.replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "").trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
      throw new Error("AIの回答形式を読み取れませんでした。");
    }
  }

  function normalizeAiAnswer(answer) {
    return {
      choices: answer.c || answer.choices || [],
      answer: answer.t || answer.answer || "",
      sentence: answer.s || answer.sentence || ""
    };
  }

  function buildAnswerRecords(groups, parsed) {
    const records = [];
    for (const answer of parsed.a || parsed.answers || []) {
      const index = Number(answer.q);
      const group = groups[index];
      if (!group) continue;
      const normalizedAnswer = normalizeAiAnswer(answer);
      const value = group.kind === "text"
        ? normalizeText(normalizedAnswer.answer)
        : [...new Set(normalizedAnswer.choices.map(Number))]
          .filter((choice) => Number.isInteger(choice) && group.options[choice])
          .map((choice) => group.options[choice].text)
          .join(" / ");
      if (value) records.push(createAnswerRecord(group, index, normalizedAnswer, value));
    }
    return records;
  }

  function createAnswerRecord(group, index, answer, value) {
    const match = group.question.match(/(?:設問|問)\s*(\d+)/u);
    return {
      number: match?.[1] || String(index + 1),
      marker: group.marker || "",
      sentence: normalizeText(answer.sentence),
      value: normalizeText(value),
      group
    };
  }

  function formatAnswerTemplate(records) {
    const buckets = new Map();
    for (const record of records) {
      if (!buckets.has(record.number)) buckets.set(record.number, []);
      buckets.get(record.number).push(record);
    }

    const lines = [];
    for (const [number, groupedRecords] of buckets) {
      const completedSentence = groupedRecords.find((record) => record.sentence)?.sentence || buildFilledSentence(groupedRecords);
      const markerAnswers = groupedRecords.filter((record) => record.marker)
        .map((record) => `${record.marker}=${record.value}`).join("、");
      const plainAnswers = groupedRecords.map((record) => record.value).filter(Boolean).join(" / ");
      const answer = completedSentence || markerAnswers || plainAnswers;
      lines.push(formatTemplateLine(number, answer));
    }
    return lines.join("\n");
  }

  function formatTemplateLine(number, answer) {
    return `設問${normalizeText(number)} ; (${normalizeText(answer) || "未取得"})`;
  }

  function renderTemplateOutput(templateText) {
    const fragment = document.createDocumentFragment();
    const lines = String(templateText).split("\n");
    lines.forEach((line, index) => {
      if (index) fragment.append(document.createTextNode("\n"));
      const match = line.match(/^(設問[^;]+ ; \()(.*)(\))$/u);
      if (!match) {
        fragment.append(document.createTextNode(line));
        return;
      }

      const lineElement = document.createElement("span");
      lineElement.className = "essential-answer-line";
      lineElement.append(document.createTextNode(match[1]));
      const answerElement = document.createElement("strong");
      answerElement.textContent = match[2];
      lineElement.append(answerElement, document.createTextNode(match[3]));
      fragment.append(lineElement);
    });
    output.replaceChildren(fragment);
  }

  function buildFilledSentence(records) {
    if (!records.length || records.some((record) => !record.marker)) return "";
    const displaySources = records.map((record) => record.group.displayQuestion).filter(Boolean);
    let source = (displaySources.length ? displaySources : records.map((record) => record.group.question))
      .sort((a, b) => b.length - a.length)[0] || "";
    for (const record of records) {
      source = source.replace(new RegExp(`(?<![ア-ンA-Z])${escapeRegExp(record.marker)}(?![ア-ンA-Z])`, "gu"), record.value);
    }
    if (!displaySources.length) {
      const heading = [...source.matchAll(/(?:設問|問)\s*\d+[^\n。！？!?]{0,24}/gu)].at(-1);
      if (heading?.index !== undefined) source = source.slice(heading.index + heading[0].length);
    }
    return normalizeText(source).replace(/^(?:配点\s*\d+)?\s*/u, "").slice(0, 1200);
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  async function sendAiCached(mode, payload) {
    const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
    const cacheKey = `${mode}:${serialized}`;
    const cached = state.aiCache.get(cacheKey);
    if (cached) {
      showStatus("前回と同じ内容 · API消費なし", "success");
      return { ...cached, cached: true };
    }

    const result = await browser.runtime.sendMessage({ type: "essential:ai", mode, payload });
    state.aiCache.set(cacheKey, result);
    if (state.aiCache.size > 6) state.aiCache.delete(state.aiCache.keys().next().value);
    return { ...result, cached: false };
  }

  async function requestCompleteAiAnswers(groups, onRetry, answerMode = state.answerMode) {
    const answersByIndex = new Map();
    let usage = { input: 0, output: 0 };
    let cached = true;

    const mergeResult = (result, originalIndexes = null) => {
      usage = {
        input: usage.input + (Number(result.usage?.input) || 0),
        output: usage.output + (Number(result.usage?.output) || 0)
      };
      cached = cached && Boolean(result.cached);
      const parsed = parseJsonResponse(result.text);
      for (const answer of parsed.a || parsed.answers || []) {
        const localIndex = Number(answer.q);
        const originalIndex = originalIndexes ? originalIndexes[localIndex] : localIndex;
        if (!Number.isInteger(originalIndex) || originalIndex < 0 || originalIndex >= groups.length) continue;
        if (!isCompleteAiAnswer(groups[originalIndex], answer)) continue;
        answersByIndex.set(originalIndex, { ...answer, q: originalIndex });
      }
    };

    try {
      mergeResult(await sendAiCached("classi-answer", buildAnswerPayload(groups, answerMode)));
    } catch (error) {
      if (!/回答形式|JSON|Unexpected end|position/iu.test(error?.message || "")) throw error;
    }
    let missing = groups.map((_, index) => index).filter((index) => !answersByIndex.has(index));
    if (missing.length) {
      onRetry?.(missing.length);
      const batchSize = missing.length > 12 ? 10 : missing.length;
      for (let offset = 0; offset < missing.length; offset += batchSize) {
        const originalIndexes = missing.slice(offset, offset + batchSize);
        const retryGroups = originalIndexes.map((index) => groups[index]);
        try {
          mergeResult(await sendAiCached("classi-answer", buildAnswerPayload(retryGroups, answerMode)), originalIndexes);
        } catch (error) {
          if (!/回答形式|JSON|Unexpected end|position/iu.test(error?.message || "")) throw error;
        }
      }
      missing = groups.map((_, index) => index).filter((index) => !answersByIndex.has(index));
    }

    return {
      parsed: { a: [...answersByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, answer]) => answer) },
      usage,
      cached,
      missing
    };
  }

  function isCompleteAiAnswer(group, answer) {
    const normalized = normalizeAiAnswer(answer);
    if (group.kind === "text") return Boolean(normalizeText(normalized.answer));
    return normalized.choices.map(Number)
      .some((choice) => Number.isInteger(choice) && choice >= 0 && choice < group.options.length);
  }

  function questionNumberForGroup(group, fallbackIndex) {
    return group?.question.match(/(?:設問|問)\s*(\d+)/u)?.[1] || String(fallbackIndex + 1);
  }

  function buildAnswerPayload(groups, answerMode = "standard") {
    const questions = groups.map((group, q) => ({
      q,
      n: group.question.match(/(?:設問|問)\s*(\d+)/u)?.[1] || String(q + 1),
      k: group.kind === "single" ? "s" : group.kind === "multiple" ? "m" : "t",
      p: compactQuestionForAi(group.question),
      o: (group.options || []).map((option) => compactOptionForAi(option.text)),
      b: group.marker || ""
    }));

    const fragments = questions.map((item) => splitQuestionFragments(item.p));
    const common = questions.length > 1
      ? fragments[0].filter((fragment) => fragment.length >= 12
        && !/^(?:設問|問)\s*\d+/u.test(fragment)
        && fragments.every((list) => list.includes(fragment)))
      : [];
    const commonContext = [...new Set(common)].join(" ").slice(0, 600);

    if (commonContext) {
      for (const question of questions) {
        for (const fragment of common) question.p = normalizeText(question.p.replace(fragment, " "));
      }
    }
    return { m: answerMode === "fast" ? "f" : "s", c: commonContext, q: questions };
  }

  function splitQuestionFragments(value) {
    return normalizeText(value).split(/(?<=[。！？!?])\s+|(?=(?:設問|問)\s*\d+)/u).map(normalizeText).filter(Boolean);
  }

  function compactQuestionForAi(value) {
    const text = normalizeText(value)
      .replace(/(?:選択してください|入力してください|回答してください)[。.]?/gu, " ")
      .replace(/(?:ファイルを添付する|添付ファイル|解答欄)/gu, " ");
    const parts = splitQuestionFragments(text);
    const unique = [...new Set(parts)].join(" ");
    if (unique.length <= 900) return unique;
    return `${unique.slice(0, 260)} … ${unique.slice(-620)}`;
  }

  function compactOptionForAi(value) {
    const text = normalizeText(value);
    return text.length <= 260 ? text : `${text.slice(0, 250)}…`;
  }

  function usageLabel(usage) {
    if (!usage?.input && !usage?.output) return "";
    return ` · 入力${usage.input.toLocaleString()} / 出力${usage.output.toLocaleString()} token`;
  }

  function resolveAnswerMode(groups) {
    if (!state.answerAuto) return state.answerMode;
    if (groups.length !== 1 || groups[0]?.kind !== "single") return "standard";
    const question = normalizeText(groups[0]?.question);
    const needsAccuracy = /挿入|位置|並べ替え|並び替え|語順|記述|説明|理由|証明|計算|英作文|すべて選/u.test(question);
    return needsAccuracy ? "standard" : "fast";
  }

  function answerModeLabel(mode = state.answerMode) {
    const label = mode === "fast" ? "高速" : "標準";
    return state.answerAuto ? `Auto→${label}` : label;
  }

  function elapsedSeconds(startedAt) {
    return ((Date.now() - startedAt) / 1000).toFixed(2);
  }

  function detectRouteChange() {
    const nextRoute = location.href;
    const nextSignature = pageContentSignature();
    const routeChanged = state.route !== nextRoute;
    const contentChanged = Boolean(state.pageSignature && nextSignature && state.pageSignature !== nextSignature);
    if (!routeChanged && !contentChanged) {
      if (!state.pageSignature && nextSignature) state.pageSignature = nextSignature;
      return;
    }
    state.route = nextRoute;
    state.pageSignature = nextSignature;
    state.requestId += 1;
    setBusy(false);
    output.textContent = state.answerAuto
      ? "新しい問題を検出しました。Autoで問題を読み取り、回答欄へ反映します。"
      : "新しいページを検出しました。「読み取り」で解説を始められます。";
    showStatus(state.answerAuto ? "ページ切替 · Auto回答を準備中" : "ページが切り替わりました", "neutral");
    queryAllDocuments("[data-essential-picked]").forEach((element) => {
      element.removeAttribute("data-essential-picked");
      element.style.removeProperty("outline");
      element.style.removeProperty("outline-offset");
      element.style.removeProperty("border-radius");
    });
    if (state.answerAuto) scheduleAutoAnswer();
  }

  function schedulePageChangeCheck() {
    clearTimeout(state.routeCheckTimer);
    state.routeCheckTimer = setTimeout(() => {
      detectRouteChange();
      if (state.answerAuto) scheduleAutoAnswer();
    }, 80);
  }

  function scheduleAutoAnswer(delay = 160) {
    clearTimeout(state.autoAnswerTimer);
    if (!state.answerAuto || !isClassiPage()) return;
    state.autoAnswerTimer = setTimeout(() => { void runAutoAnswer(); }, delay);
  }

  async function runAutoAnswer() {
    if (!state.answerAuto || !isClassiPage()) return;
    if (state.busy) {
      scheduleAutoAnswer(220);
      return;
    }
    await waitForQuestionDomStable();
    if (!state.answerAuto || state.busy || !hasPotentialAnswerControls()) return;
    const answerKey = currentAutoAnswerKey();
    if (!answerKey || answerKey === state.lastAutoAnswerKey) return;
    state.lastAutoAnswerKey = answerKey;
    await answerClassiQuestions({ automatic: true });
  }

  function currentAutoAnswerKey() {
    const signature = pageContentSignature();
    return signature ? `${location.href}|${signature}` : "";
  }

  function hasPotentialAnswerControls() {
    const selector = [
      "tui-answer-form",
      ".spen-ly-question-section input",
      ".spen-ly-question-section select",
      ".spen-ly-question-section image-selector",
      ".spen-ly-question-section [role='combobox']"
    ].join(",");
    return queryAllDocuments(selector).length > 0;
  }

  function pageContentSignature() {
    const selectors = [
      "app-question-answer-layout [data-testid='question-number-container']",
      "tui-section-question > .title",
      "tui-question-content",
      ".spen-ly-question-section"
    ];
    const parts = selectors.flatMap((selector) => queryAllDocuments(selector).slice(0, 12))
      .map((element) => normalizeText(element.textContent))
      .filter(Boolean);
    return [...new Set(parts)].join("|").slice(0, 6000);
  }

  async function waitForQuestionDomStable() {
    let previous = pageContentSignature();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await wait(35);
      const current = pageContentSignature();
      if (current && current === previous) return;
      previous = current;
    }
  }

  function setBusy(busy, message = "") {
    state.busy = busy;
    readButton.disabled = busy;
    answerButton.disabled = busy;
    refreshAnswerModeControls();
    panel.classList.toggle("is-busy", busy);
    if (message) showStatus(message, busy ? "working" : "neutral");
  }

  function showStatus(message, kind) {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function friendlyError(error) {
    const message = error?.message || String(error);
    if (/API key|APIキー|401|403/iu.test(message)) {
      settings.hidden = false;
      return `APIキーを確認してください。\n\n${message}`;
    }
    return `うまく処理できませんでした。\n\n${message}`;
  }

  function normalizeText(value) {
    return String(value || "").replace(/[\t\r ]+/gu, " ").replace(/\n+/gu, " ").trim();
  }

  function wait(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, Number(value) || minimum));
  }

  function panelMarkup() {
    return `
      <aside class="essential-panel" aria-label="Solver Plus AI解説パネル">
        <button class="essential-handle" aria-label="Solver Plusを閉じる" aria-expanded="true">
          <svg class="essential-chevron" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M14.5 6.5 9 12l5.5 5.5" />
          </svg>
          <span class="essential-grip" aria-hidden="true"></span>
        </button>
        <section class="essential-card">
          <header class="essential-header">
            <span class="essential-orb" aria-hidden="true"><img src="${browser.runtime.getURL("icons/essential.png")}" alt=""></span>
            <span><strong>Solver Plus</strong><small>AI page guide <em data-version></em></small></span>
            <button class="essential-icon-button" data-action="settings" aria-label="API設定">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.37a1.7 1.7 0 0 0-1 .63 1.7 1.7 0 0 0-.34 1.03V21h-4v-.09A1.7 1.7 0 0 0 8.6 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.23 15a1.7 1.7 0 0 0-.63-1 1.7 1.7 0 0 0-1.03-.34H2.5v-4h.09A1.7 1.7 0 0 0 4.1 8.6a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 8.5 4.23a1.7 1.7 0 0 0 1-.63 1.7 1.7 0 0 0 .34-1.03V2.5h4v.09A1.7 1.7 0 0 0 14.9 4.1a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.27 8.5a1.7 1.7 0 0 0 .63 1 1.7 1.7 0 0 0 1.03.34H21v4h-.09A1.7 1.7 0 0 0 19.4 15Z"/></svg>
            </button>
          </header>
          <div class="essential-settings" hidden>
            <label>AI APIキー<input class="essential-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="AI APIキーを入力"></label>
            <button data-action="save-key">この端末に保存</button>
            <small>Gemini対応。キーはFirefoxの拡張機能ストレージ内だけに保存されます。</small>
          </div>
          <div class="essential-actions">
            <button class="essential-primary" data-action="read">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H11v16H6.5A2.5 2.5 0 0 0 4 21.5v-16ZM20 5.5A2.5 2.5 0 0 0 17.5 3H13v16h4.5a2.5 2.5 0 0 1 2.5 2.5v-16Z"/></svg>
              <span>読み取り</span>
            </button>
            <div class="essential-answer-mode" role="group" aria-label="AI回答モード">
              <button type="button" data-answer-mode="standard" aria-pressed="true"><span>標準</span><small>正答率80%</small></button>
              <button type="button" data-answer-mode="fast" aria-pressed="false"><span>高速</span><small>正答率60%</small></button>
            </div>
            <label class="essential-auto-mode"><input type="checkbox" data-answer-auto><span><strong>Auto</strong><small>問題を検知して自動回答</small></span></label>
            <button class="essential-secondary" data-action="answer">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
              <span>Classi AI自動回答</span>
            </button>
          </div>
          <div class="essential-status" data-kind="neutral">準備できました</div>
          <article class="essential-output" aria-live="polite">「読み取り」を押すと、このページ全体をAIが短く解説します。</article>
          <footer><i class="essential-lock" aria-hidden="true"></i><span>ページ本文のみを送信</span><strong>by 右クリック</strong></footer>
        </section>
      </aside>`;
  }

  function styles() {
    return `<style>
      :host { all: initial; color-scheme: light dark; }
      * { box-sizing: border-box; }
      button, input { font: inherit; }
      .essential-panel {
        position: fixed; right: 0; top: 20vh; width: 354px; display: flex; align-items: center;
        pointer-events: auto; transform: translateX(0); transition: transform .48s cubic-bezier(.2,.8,.2,1);
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Hiragino Sans", "Yu Gothic UI", sans-serif;
        color: #17202c; filter: drop-shadow(0 18px 42px rgba(15,23,42,.18));
      }
      .essential-panel.is-closed { transform: translateX(326px); }
      .essential-panel.is-closed .essential-chevron { transform: rotate(180deg); }
      .essential-handle {
        position: relative; z-index: 2; width: 34px; height: 72px; flex: 0 0 34px; border: 1px solid rgba(255,255,255,.7);
        border-right: 0; border-radius: 18px 0 0 18px; background: rgba(246,249,255,.78); color: #445168;
        backdrop-filter: blur(24px) saturate(175%); -moz-backdrop-filter: blur(24px) saturate(175%);
        box-shadow: -8px 9px 24px rgba(39,55,88,.12), inset 0 1px rgba(255,255,255,.9);
        cursor: ns-resize; display: grid; place-items: center; padding: 0; touch-action: none;
      }
      .essential-handle:focus-visible, button:focus-visible, input:focus-visible { outline: 3px solid rgba(63,132,255,.35); outline-offset: 2px; }
      .essential-chevron { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; transition: transform .45s cubic-bezier(.2,.8,.2,1); }
      .essential-grip { position:absolute; left:4px; width:3px; height:20px; border-radius:3px; background:linear-gradient(#c4cbda 0 25%,transparent 25% 38%,#c4cbda 38% 62%,transparent 62% 75%,#c4cbda 75%); opacity:.6; }
      .essential-card {
        width: 320px; max-height: min(620px, calc(100vh - 24px)); overflow: hidden; border: 1px solid rgba(255,255,255,.78);
        border-radius: 24px 0 0 24px; background: linear-gradient(145deg,rgba(255,255,255,.9),rgba(242,247,255,.78));
        backdrop-filter: blur(30px) saturate(180%); -moz-backdrop-filter: blur(30px) saturate(180%);
        box-shadow: inset 0 1px 0 rgba(255,255,255,.95), inset 1px 0 0 rgba(255,255,255,.7); display: flex; flex-direction: column;
      }
      .essential-header { display:flex; align-items:center; gap:10px; padding:18px 18px 12px; }
      .essential-header > span:nth-child(2) { display:grid; line-height:1.05; }
      .essential-header strong { font-size:17px; letter-spacing:-.02em; font-weight:700; }
      .essential-header small { margin-top:5px; color:#748094; font-size:10px; letter-spacing:.08em; text-transform:uppercase; }
      .essential-header small em { margin-left:4px; padding:2px 5px; border-radius:6px; background:rgba(105,117,151,.1); color:#69758b; font-size:8px; font-style:normal; letter-spacing:.03em; vertical-align:1px; }
      .essential-orb { width:34px; height:34px; border-radius:11px; display:grid; place-items:center; overflow:hidden; background:radial-gradient(circle at 30% 20%,#fff 0 5%,#95d7ff 21%,#818cff 53%,#b76eff 82%,#7b54e9); box-shadow:0 7px 18px rgba(100,105,235,.28), inset 0 1px 4px rgba(255,255,255,.8); }
      .essential-orb i { width:15px; height:15px; border:2px solid rgba(255,255,255,.92); border-radius:50%; animation: essential-orbit 3.2s ease-in-out infinite; }
      @keyframes essential-orbit { 0%,100%{transform:scale(.72);opacity:.68} 50%{transform:scale(1.12);opacity:1} }
      .essential-icon-button { margin-left:auto; width:32px; height:32px; border:0; border-radius:10px; background:rgba(112,125,149,.08); color:#657186; cursor:pointer; display:grid; place-items:center; transition:.2s ease; }
      .essential-icon-button:hover { background:rgba(84,104,139,.14); transform:rotate(12deg); }
      .essential-icon-button svg { width:17px; fill:none; stroke:currentColor; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round; }
      .essential-settings { margin:0 14px 12px; padding:13px; border-radius:16px; background:rgba(221,230,246,.52); border:1px solid rgba(255,255,255,.82); animation:essential-sheet .25s ease-out; }
      @keyframes essential-sheet { from{opacity:0;transform:translateY(-7px)} }
      .essential-settings label { display:grid; gap:6px; color:#4c586b; font-size:11px; font-weight:650; }
      .essential-key-input { width:100%; border:1px solid rgba(111,127,156,.22); border-radius:10px; padding:9px 10px; background:rgba(255,255,255,.78); color:#182132; font-size:12px; }
      .essential-settings button { margin-top:8px; width:100%; border:0; border-radius:10px; padding:8px; color:white; background:#6877e8; cursor:pointer; font-size:12px; font-weight:650; }
      .essential-settings small { display:block; margin-top:7px; color:#788397; font-size:9px; line-height:1.45; }
      .essential-actions { display:grid; grid-template-columns:1fr; gap:8px; padding:2px 14px 12px; }
      .essential-actions button { min-height:42px; border-radius:13px; display:flex; align-items:center; justify-content:center; gap:8px; cursor:pointer; font-size:13px; font-weight:680; transition:transform .18s ease, box-shadow .18s ease, filter .18s ease; }
      .essential-actions button:hover:not(:disabled) { transform:translateY(-1px); filter:brightness(1.03); }
      .essential-actions button:active:not(:disabled) { transform:scale(.975); }
      .essential-actions button:disabled { opacity:.58; cursor:wait; }
      .essential-actions svg { width:18px; height:18px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
      .essential-primary { border:0; color:white; background:linear-gradient(115deg,#576fea,#8d68ee); box-shadow:0 8px 18px rgba(96,87,222,.24), inset 0 1px rgba(255,255,255,.28); }
      .essential-secondary { border:1px solid rgba(102,118,149,.15); color:#4e5a72; background:rgba(255,255,255,.65); box-shadow:inset 0 1px rgba(255,255,255,.8); }
      .essential-answer-mode { display:grid; grid-template-columns:1fr 1fr; gap:3px; padding:3px; border:1px solid rgba(108,123,151,.14); border-radius:13px; background:rgba(211,221,238,.4); box-shadow:inset 0 1px 3px rgba(52,66,94,.06); }
      .essential-answer-mode button { min-height:34px; border:0; border-radius:10px; color:#748094; background:transparent; box-shadow:none; display:grid; align-content:center; gap:1px; line-height:1.05; }
      .essential-answer-mode button small { font-size:8px; font-weight:600; opacity:.72; }
      .essential-answer-mode button.is-selected { color:#5261d4; background:rgba(255,255,255,.82); box-shadow:0 3px 10px rgba(55,69,110,.11),inset 0 1px rgba(255,255,255,.95); animation:essential-mode-pop .22s ease-out; }
      .essential-answer-mode.is-auto button { opacity:.52; }
      .essential-auto-mode { display:flex; align-items:center; gap:9px; padding:7px 10px; border:1px solid rgba(108,123,151,.12); border-radius:12px; color:#59667b; background:rgba(255,255,255,.38); cursor:pointer; transition:background .2s ease,transform .2s ease; }
      .essential-auto-mode:hover { background:rgba(255,255,255,.62); transform:translateY(-1px); }
      .essential-auto-mode input { width:16px; height:16px; margin:0; accent-color:#6877e8; cursor:pointer; }
      .essential-auto-mode input:disabled { cursor:wait; }
      .essential-auto-mode span { display:grid; gap:2px; line-height:1; }
      .essential-auto-mode strong { font-size:11px; font-weight:750; }
      .essential-auto-mode small { color:#8490a3; font-size:8px; font-weight:600; }
      .essential-auto-mode:has(input:checked) { color:#5261d4; border-color:rgba(104,119,225,.28); background:rgba(225,229,255,.64); box-shadow:0 4px 12px rgba(75,88,174,.1); }
      @keyframes essential-mode-pop { from{transform:scale(.94);opacity:.65} }
      .essential-status { margin:0 17px 9px; color:#728096; font-size:10px; display:flex; align-items:center; gap:7px; }
      .essential-status::before { content:""; width:6px; height:6px; border-radius:50%; background:#9aa5b7; box-shadow:0 0 0 3px rgba(154,165,183,.12); }
      .essential-status[data-kind="success"]::before { background:#36b984; box-shadow:0 0 0 3px rgba(54,185,132,.14); }
      .essential-status[data-kind="error"]::before { background:#ef6a6a; box-shadow:0 0 0 3px rgba(239,106,106,.14); }
      .essential-status[data-kind="working"]::before { background:#6e7ff0; box-shadow:0 0 0 3px rgba(110,127,240,.15); animation:essential-pulse 1s ease-in-out infinite; }
      @keyframes essential-pulse { 50%{transform:scale(1.55);opacity:.55} }
      .essential-output { margin:0 14px; padding:15px; min-height:132px; max-height:310px; overflow:auto; border-radius:17px; border:1px solid rgba(255,255,255,.85); background:rgba(255,255,255,.54); color:#344054; font-size:12.5px; line-height:1.75; white-space:pre-wrap; scrollbar-width:thin; scrollbar-color:#c7cede transparent; box-shadow:inset 0 1px 8px rgba(65,83,117,.035); }
      .essential-answer-line strong { color:#5967d9; font-weight:800; }
      .is-busy .essential-output { animation:essential-breathe 1.8s ease-in-out infinite; }
      @keyframes essential-breathe { 50%{background:rgba(240,244,255,.84)} }
      footer { display:flex; align-items:center; gap:7px; padding:11px 17px 14px; color:#8b94a5; font-size:9px; }
      footer .essential-lock { width:12px; height:8px; flex:0 0 12px; border:1.5px solid #8793a7; border-radius:2px; position:relative; }
      footer .essential-lock::before { content:""; position:absolute; width:6px; height:5px; border:1.5px solid #8793a7; border-bottom:0; border-radius:6px 6px 0 0; left:1.5px; top:-6px; }
      footer strong { margin-left:auto; color:#737f94; font-size:9px; font-weight:650; letter-spacing:.02em; white-space:nowrap; }
      [data-essential-picked="true"] { outline:2px solid rgba(103,117,235,.55)!important; outline-offset:3px!important; border-radius:7px!important; transition:outline-color .3s ease!important; }
      @media (prefers-color-scheme: dark) {
        .essential-panel { color:#f2f5fa; }
        .essential-card { background:linear-gradient(145deg,rgba(36,42,54,.94),rgba(26,31,43,.88)); border-color:rgba(255,255,255,.14); }
        .essential-handle { background:rgba(39,45,59,.9); border-color:rgba(255,255,255,.15); color:#c6cfdf; }
        .essential-header small,.essential-status,footer { color:#9ba7bb; }
        .essential-settings { background:rgba(14,19,29,.48); border-color:rgba(255,255,255,.1); }
        .essential-settings label,.essential-secondary { color:#ced6e5; }
        .essential-key-input,.essential-secondary,.essential-output { color:#e9edf5; background:rgba(15,20,30,.52); border-color:rgba(255,255,255,.1); }
        .essential-answer-mode { background:rgba(12,17,27,.45); border-color:rgba(255,255,255,.09); }
        .essential-answer-mode button { color:#98a5ba; }
        .essential-answer-mode button.is-selected { color:#c4caff; background:rgba(91,104,170,.3); box-shadow:0 3px 12px rgba(0,0,0,.16),inset 0 1px rgba(255,255,255,.08); }
        .essential-auto-mode { color:#c6cede; background:rgba(15,20,30,.42); border-color:rgba(255,255,255,.08); }
        .essential-auto-mode:has(input:checked) { color:#c4caff; background:rgba(91,104,170,.24); border-color:rgba(170,179,255,.2); }
        .essential-output { color:#dbe2ee; }
        .essential-answer-line strong { color:#b4bcff; }
      }
      /* ガラス操作面と読みやすい本文面の共通トークン。 */
      :host {
        --glass:rgba(249,250,253,.62); --glass-edge:rgba(119,130,151,.22); --glass-blur:28px;
        --surface:rgba(255,255,255,.91); --ink:#202a3a; --muted:#566277; --accent:#4965cb;
        --control:rgba(255,255,255,.48); --selected:rgba(255,255,255,.9);
        --radius:24px; --control-radius:14px; --text-scale:1;
        --ambient-shadow:0 12px 34px rgba(19,40,30,.15);
      }
      [hidden] { display:none!important; }
      .essential-panel { --panel-x:0px; --panel-y:0px; --open-progress:1; width:min(386px,calc(100vw - 8px)); right:8px; transform:translate3d(var(--panel-x),var(--panel-y),0); transition:none; filter:none; color:var(--ink); }
      .essential-panel.is-closed { transform:translate3d(var(--panel-x),var(--panel-y),0); }
      .essential-card { position:relative; isolation:isolate; width:calc(100% - 34px); max-height:calc(100dvh - 24px); border-radius:var(--radius); border:1px solid var(--glass-edge); background:linear-gradient(135deg,rgba(255,255,255,.14),transparent 45%),var(--glass); backdrop-filter:blur(var(--glass-blur)) saturate(145%); box-shadow:var(--ambient-shadow),inset 0 1px rgba(255,255,255,.55),inset 1px 0 rgba(255,255,255,.18); }
      .essential-handle { border:1px solid var(--glass-edge); border-right:0; border-radius:16px 0 0 16px; height:66px; color:var(--muted); background:var(--glass); backdrop-filter:blur(12px); box-shadow:-5px 8px 18px rgba(19,40,30,.08); cursor:grab; }
      .essential-handle:active { cursor:grabbing; }
      .essential-chevron { transform:rotate(calc((1 - var(--open-progress)) * 180deg)); transition:none; }
      .essential-panel.is-closed .essential-chevron { transform:rotate(calc((1 - var(--open-progress)) * 180deg)); }
      .essential-header { padding:20px 20px 16px; gap:12px; }
      .essential-header strong { font-size:18px; font-weight:700; letter-spacing:-.035em; }
      .essential-header small { font-size:9px; letter-spacing:.09em; color:var(--muted); }
      .essential-header small em { color:var(--muted); background:rgba(85,113,97,.08); }
      .essential-orb { width:40px; height:40px; flex:0 0 40px; border-radius:12px; background:transparent; box-shadow:0 3px 8px rgba(49,77,24,.13); }
      .essential-orb img { display:block; width:40px; height:40px; min-width:40px; min-height:40px; object-fit:contain; border:0; border-radius:11px; }
      .essential-icon-button { color:var(--muted); background:var(--control); border:1px solid var(--glass-edge); border-radius:12px; }
      .essential-icon-button:hover { transform:none; background:var(--selected); }
      .essential-settings { background:var(--surface); border:1px solid var(--glass-edge); border-radius:18px; animation:none; }
      .essential-settings label { color:var(--ink); }
      .essential-settings small { color:var(--muted); font-size:10px; }
      .essential-settings button { background:var(--accent); }
      .essential-key-input { color:var(--ink); background:var(--control); border-color:var(--glass-edge); }
      .essential-actions { padding:0 18px 14px; gap:9px; }
      .essential-actions button { min-height:44px; border-radius:var(--control-radius); transition:background .15s,box-shadow .15s; }
      button { position:relative; touch-action:manipulation; transform-origin:var(--touch-x,50%) var(--touch-y,50%); }
      button::after { content:""; position:absolute; inset:0; border-radius:inherit; pointer-events:none; opacity:0; background:radial-gradient(circle at var(--touch-x,50%) var(--touch-y,50%),rgba(255,255,255,.28),transparent 70%); }
      button.is-pressed::after { opacity:1; }
      .essential-actions button:hover:not(:disabled),.essential-actions button:active:not(:disabled) { transform:none; filter:none; }
      .essential-primary { color:#fff; background:linear-gradient(120deg,#526dd1,#6b70cc); box-shadow:0 5px 12px rgba(61,76,148,.16),inset 0 1px rgba(255,255,255,.2); }
      .essential-secondary { background:var(--control); color:var(--ink); border-color:var(--glass-edge); box-shadow:inset 0 1px rgba(255,255,255,.3); }
      .essential-answer-mode { padding:4px; border-radius:16px; border:1px solid var(--glass-edge); background:rgba(90,104,133,.065); box-shadow:none; }
      .essential-answer-mode button { min-height:40px; color:var(--muted); background:transparent; }
      .essential-answer-mode button small { font-size:10px; opacity:1; }
      .essential-answer-mode button.is-selected { color:var(--accent); background:var(--selected); box-shadow:0 2px 6px rgba(22,49,34,.08); animation:none; }
      .essential-auto-mode { padding:11px 12px; color:var(--ink); background:var(--control); border-color:var(--glass-edge); }
      .essential-auto-mode:hover { transform:none; background:var(--selected); }
      .essential-auto-mode:has(input:checked) { color:var(--accent); border-color:var(--glass-edge); background:var(--selected); box-shadow:none; }
      .essential-auto-mode input { accent-color:var(--accent); }
      .essential-auto-mode strong { font-size:12px; }
      .essential-auto-mode small { font-size:10px; color:var(--muted); }
      .essential-status { font-size:11px; line-height:1.5; color:var(--muted); margin:0 20px 10px; min-height:17px; }
      .essential-status::before { flex:0 0 6px; }
      .essential-status[data-kind="working"]::before { background:var(--accent); box-shadow:0 0 0 3px rgba(52,116,91,.12); }
      .essential-output { margin:0 18px; padding:17px; min-height:120px; flex:1 1 auto; font-size:calc(13px * var(--text-scale)); color:var(--ink); line-height:1.8; background:var(--surface); border:1px solid var(--glass-edge); border-radius:18px; box-shadow:none; overflow-wrap:anywhere; }
      .essential-answer-line strong { color:var(--accent); }
      .is-busy .essential-output { animation:none; }
      footer { color:var(--muted); padding:15px 20px 17px; font-size:10px; }
      footer strong { color:var(--muted); }
      @media (prefers-color-scheme: dark) {
        :host { --glass:rgba(32,36,46,.68); --glass-edge:rgba(213,222,242,.19); --surface:rgba(20,24,33,.93); --ink:#eef1f8; --muted:#bdc6d8; --accent:#b7c5ff; --control:rgba(205,216,244,.08); --selected:rgba(189,205,255,.18); --ambient-shadow:0 12px 34px rgba(0,0,0,.23); }
        .essential-primary { color:#fff; background:linear-gradient(120deg,#5266be,#6866b6); }
      }
      @supports not (backdrop-filter:blur(1px)) { :host { --glass:rgba(240,246,242,.98); } }
      @media (prefers-color-scheme: dark) { @supports not (backdrop-filter:blur(1px)) { :host { --glass:#282e3a; } } }
      @media (prefers-reduced-transparency: reduce) { :host { --glass:#f0f5f1; --surface:#fff; --glass-blur:0px; } }
      @media (prefers-color-scheme: dark) and (prefers-reduced-transparency: reduce) { :host { --glass:#243029; --surface:#151d19; } }
      @media (forced-colors: active) { .essential-card,.essential-output,button { background:Canvas; color:CanvasText; border:1px solid CanvasText; } }
      @media (prefers-reduced-motion: reduce) { *,*::before,*::after { animation:none!important; transition-duration:.01ms!important; } }
    </style>`;
  }
})();
