(() => {
  "use strict";

  const previousHost = document.getElementById("essential-extension-root");
  if (globalThis.__solverPlusAlive && document.documentElement.dataset.essentialLoaded === "true" && previousHost?.isConnected) {
    return;
  }
  document.dispatchEvent(new CustomEvent("solver-plus:teardown"));
  previousHost?.remove();
  globalThis.__solverPlusAlive = true;
  document.documentElement.dataset.essentialLoaded = "initializing";

  const state = {
    opened: true,
    busy: false,
    answerMode: "fast",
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
    answerAutoControl.hidden = true;
  }

  restorePreferences();
  handle.addEventListener("click", togglePanel);
  handle.addEventListener("pointerdown", beginDrag);
  readButton.addEventListener("click", readPage);
  answerButton.addEventListener("click", () => answerClassiQuestions());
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
  const mountCheckTimer = setInterval(() => {
    ensureHostMounted();
    detectRouteChange();
  }, 600);

  function teardown() {
    globalThis.__solverPlusAlive = false;
    clearInterval(mountCheckTimer);
    clearTimeout(state.routeCheckTimer);
    clearTimeout(state.autoAnswerTimer);
    pageObserver.disconnect();
    window.removeEventListener("pointermove", dragPanel);
    window.removeEventListener("pointerup", endDrag);
    window.removeEventListener("pointercancel", endDrag);
    window.removeEventListener("resize", clampPanel);
    document.removeEventListener("solver-plus:teardown", teardown);
    host.remove();
  }
  document.addEventListener("solver-plus:teardown", teardown);

  function mountHost() {
    (document.body || document.documentElement).append(host);
  }

  function ensureHostMounted() {
    if (!host.isConnected) mountHost();
  }

  async function restorePreferences() {
    const stored = await browser.storage.local.get(["panelTop", "aiApiKey", "geminiApiKey", "answerAuto", "aiAnswerCache"]);
    const defaultTop = Math.max(16, (innerHeight - panel.offsetHeight) / 2);
    panel.style.top = `${clamp(stored.panelTop ?? defaultTop, 12, Math.max(12, innerHeight - 110))}px`;
    keyInput.value = stored.aiApiKey || stored.geminiApiKey || "";
    updateAnswerAuto(Boolean(stored.answerAuto));
    if (Array.isArray(stored.aiAnswerCache)) {
      for (const entry of stored.aiAnswerCache) {
        if (entry?.k && entry?.v) state.aiCache.set(entry.k, entry.v);
      }
    }
  }

  function setAnswerAuto(enabled) {
    if (enabled && !state.answerAuto) state.lastAutoAnswerKey = "";
    updateAnswerAuto(enabled);
    void browser.storage.local.set({ answerAuto: state.answerAuto });
    showStatus(state.answerAuto ? "Autoオン · 問題を検知して自動回答" : "Autoオフ · 高速モードで待機", "neutral");
  }

  function updateAnswerAuto(enabled) {
    state.answerAuto = Boolean(enabled);
    answerAutoToggle.checked = state.answerAuto;
    refreshAnswerModeControls();
    if (state.answerAuto) scheduleAutoAnswer();
    else clearTimeout(state.autoAnswerTimer);
  }

  function refreshAnswerModeControls() {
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
        const groups = await collectAnswerTargets({ skipWait: true });
        if (groups.length) {
          showStatus(`${groups.length}件を${answerModeLabel()}でAI解析中…`, "working");
          const result = await requestCompleteAiAnswers(groups, (missingCount) => {
            showStatus(`不足した${missingCount}件をAIが再確認中…`, "working");
          });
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
          showStatus(`${records.length}/${groups.length}件を読み取り · ${answerModeLabel()} · ${elapsedSeconds(startedAt)}秒${usage}`, result.missing.length ? "neutral" : "success");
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
      await wait(100);

      for (let index = 0; index < positions.length; index += 1) {
        window.scrollTo({ top: positions[index], behavior: "auto" });
        await wait(40);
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
    return compactText(topDownLines, 6500);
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
      const groups = await collectAnswerTargets({ skipWait: !automatic });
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

      showStatus(`${groups.length}問を${answerModeLabel()}でAI回答中…`, "working");
      const result = await requestCompleteAiAnswers(groups, (missingCount) => {
        showStatus(`不足した${missingCount}件をAIが再確認中…`, "working");
      });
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
      showStatus(`${records.length}/${groups.length}問に回答 · ${answerModeLabel()} · ${elapsedSeconds(startedAt)}秒${usage}`, failures.length ? "neutral" : "success");
    } catch (error) {
      output.textContent = friendlyError(error);
      showStatus("自動回答に失敗しました", "error");
    } finally {
      if (requestId === state.requestId) setBusy(false);
    }
  }

  async function collectAnswerTargets({ skipWait = false } = {}) {
    if (!skipWait) await waitForQuestionDomStable();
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
      let inputs = [...choiceContainer.querySelectorAll("label.answer-selector input[type='checkbox']")]
        .filter((input) => !input.disabled && !usedControls.has(input));
      if (inputs.length < 2) {
        inputs = [...choiceContainer.querySelectorAll("input[type='checkbox']")]
          .filter((input) => !input.disabled && !usedControls.has(input));
      }
      if (!section || inputs.length < 2) continue;
      const options = inputs.map((input) => {
        const label = input.closest("label.answer-selector") || findLabel(input);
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
      if (group.kind === "multiple") {
        group.options.forEach((option, index) => {
          const shouldCheck = indexes.includes(index);
          if (Boolean(option.input.checked) !== shouldCheck) option.input.click();
          if (shouldCheck) highlightElement(option.label || option.input);
        });
      } else {
        for (const index of indexes) {
          const option = group.options[index];
          if (!option.input.checked) option.input.click();
          highlightElement(option.label || option.input);
        }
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
      await wait(8);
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

  function isConnectionError(error) {
    const message = error?.message || String(error || "");
    return /Receiving end does not exist|Could not establish connection|Extension context invalidated|message port closed/iu.test(message);
  }

  async function sendAiMessage(mode, payload) {
    if (!browser.runtime?.id) {
      throw new Error("拡張機能が更新または再読み込みされました。ページを再読み込み（F5）してください。");
    }
    const delays = [120, 260];
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        return await browser.runtime.sendMessage({ type: "essential:ai", mode, payload });
      } catch (error) {
        if (!isConnectionError(error) || attempt === delays.length) throw error;
        await wait(delays[attempt]);
      }
    }
  }

  async function sendAiCached(mode, payload) {
    const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
    const cacheKey = `${mode}:${serialized}`;
    const cached = state.aiCache.get(cacheKey);
    if (cached) {
      showStatus("キャッシュヒット · API消費なし", "success");
      return { ...cached, cached: true };
    }

    const result = await sendAiMessage(mode, payload);
    state.aiCache.set(cacheKey, result);
    if (state.aiCache.size > 20) state.aiCache.delete(state.aiCache.keys().next().value);
    const persisted = [...state.aiCache.entries()]
      .filter(([, value]) => typeof value?.text === "string" && value.text.length <= 6000)
      .slice(-20)
      .map(([k, v]) => ({ k, v: { text: v.text, usage: v.usage } }));
    Promise.resolve(browser.storage.local.set({ aiAnswerCache: persisted })).catch(() => {});
    return { ...result, cached: false };
  }

  async function requestCompleteAiAnswers(groups, onRetry) {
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
      mergeResult(await sendAiCached("classi-answer", buildAnswerPayload(groups)));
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
          mergeResult(await sendAiCached("classi-answer", buildAnswerPayload(retryGroups)), originalIndexes);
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

  function buildAnswerPayload(groups) {
    const seenOptionKey = new Map();
    const questions = groups.map((group, q) => {
      const options = (group.options || []).map((option) => compactOptionForAi(option.text));
      const item = {
        q,
        n: group.question.match(/(?:設問|問)\s*(\d+)/u)?.[1] || String(q + 1),
        k: group.kind === "single" ? "s" : group.kind === "multiple" ? "m" : "t",
        p: compactQuestionForAi(group.question)
      };
      if (options.length) {
        const optionKey = JSON.stringify(options);
        if (seenOptionKey.has(optionKey)) item.ro = seenOptionKey.get(optionKey);
        else {
          seenOptionKey.set(optionKey, q);
          item.o = options;
        }
      }
      if (group.marker) item.b = group.marker;
      return item;
    });

    const fragments = questions.map((item) => splitQuestionFragments(item.p));
    const common = questions.length > 1
      ? fragments[0].filter((fragment) => fragment.length >= 10
        && !/^(?:設問|問)\s*\d+/u.test(fragment)
        && fragments.every((list) => list.includes(fragment)))
      : [];
    const commonContext = [...new Set(common)].join(" ").slice(0, 420);

    if (commonContext) {
      for (const question of questions) {
        for (const fragment of common) question.p = normalizeText(question.p.replace(fragment, " "));
      }
    }
    const payload = { m: "f", q: questions };
    if (commonContext) payload.c = commonContext;
    return payload;
  }

  function splitQuestionFragments(value) {
    return normalizeText(value).split(/(?<=[。！？!?])\s+|(?=(?:設問|(?<!設)問)\s*\d+)/u).map(normalizeText).filter(Boolean);
  }

  function compactQuestionForAi(value) {
    const text = normalizeText(value)
      .replace(/(?:選択してください|入力してください|回答してください|選んでください)[。.]?/gu, " ")
      .replace(/(?:ファイルを添付する|添付ファイル|解答欄|（必須）|\(必須\))/gu, " ")
      .replace(/(?:配点\s*[:：]?\s*\d+\s*点|\[\s*\d+\s*点\s*\])/gu, " ");
    const parts = splitQuestionFragments(text);
    const unique = [...new Set(parts)].join(" ");
    if (unique.length <= 750) return unique;
    return `${unique.slice(0, 220)} … ${unique.slice(-510)}`;
  }

  function compactOptionForAi(value) {
    const text = normalizeText(value);
    return text.length <= 260 ? text : `${text.slice(0, 250)}…`;
  }

  function usageLabel(usage) {
    if (!usage?.input && !usage?.output) return "";
    return ` · 入力${usage.input.toLocaleString()} / 出力${usage.output.toLocaleString()} token`;
  }

  function answerModeLabel() {
    return state.answerAuto ? "Auto·高速" : "高速";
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
    if (isConnectionError(error)) {
      return `拡張機能との接続が切れました。\nアドオンを更新した直後の場合は、このページを再読み込み（F5）してからもう一度お試しください。\n\n(${message})`;
    }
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
        </button>
        <section class="essential-card">
          <header class="essential-header">
            <span class="essential-orb" aria-hidden="true"><img src="${browser.runtime.getURL("icons/solver-plus.png")}" alt=""></span>
            <div class="essential-brand">
              <strong>Solver Plus</strong>
              <em data-version></em>
            </div>
            <button class="essential-icon-button" data-action="settings" aria-label="API設定" title="API設定">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.37a1.7 1.7 0 0 0-1 .63 1.7 1.7 0 0 0-.34 1.03V21h-4v-.09A1.7 1.7 0 0 0 8.6 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.23 15a1.7 1.7 0 0 0-.63-1 1.7 1.7 0 0 0-1.03-.34H2.5v-4h.09A1.7 1.7 0 0 0 4.1 8.6a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 8.5 4.23a1.7 1.7 0 0 0 1-.63 1.7 1.7 0 0 0 .34-1.03V2.5h4v.09A1.7 1.7 0 0 0 14.9 4.1a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.27 8.5a1.7 1.7 0 0 0 .63 1 1.7 1.7 0 0 0 1.03.34H21v4h-.09A1.7 1.7 0 0 0 19.4 15Z"/></svg>
            </button>
          </header>
          <div class="essential-settings" hidden>
            <label>AI APIキー<input class="essential-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="AIza..."></label>
            <button data-action="save-key">この端末に保存</button>
            <small>Gemini対応。キーはこの端末の拡張機能ストレージ内にのみ保存されます。</small>
          </div>
          <div class="essential-actions">
            <div class="essential-action-row">
              <button class="essential-secondary" data-action="read">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H11v16H6.5A2.5 2.5 0 0 0 4 21.5v-16ZM20 5.5A2.5 2.5 0 0 0 17.5 3H13v16h4.5a2.5 2.5 0 0 1 2.5 2.5v-16Z"/></svg>
                <span>読み取り</span>
              </button>
              <button class="essential-primary" data-action="answer">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
                <span>Classi AI自動回答</span>
              </button>
            </div>
            <label class="essential-auto-mode">
              <span class="essential-auto-label"><strong>Auto</strong><small>自動回答</small></span>
              <input type="checkbox" data-answer-auto>
              <span class="essential-switch" aria-hidden="true"></span>
            </label>
          </div>
          <div class="essential-status" data-kind="neutral">準備できました</div>
          <article class="essential-output" aria-live="polite">解説や自動回答の結果がここに表示されます</article>
          <footer>
            <span class="essential-privacy">
              <svg class="essential-lock" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
              <span>ページ本文のみを送信</span>
            </span>
            <strong>by 右クリック</strong>
          </footer>
        </section>
      </aside>`;
  }

  function styles() {
    return `<style>
      :host {
        all: initial;
        color-scheme: light dark;
        --glass: rgba(249, 250, 249, 0.80);
        --glass-edge: rgba(20, 32, 24, 0.12);
        --glass-highlight: rgba(255, 255, 255, 0.78);
        --glass-blur: 24px;
        --surface: rgba(255, 255, 255, 0.95);
        --control: rgba(20, 32, 24, 0.05);
        --control-hover: rgba(20, 32, 24, 0.09);
        --selected: #ffffff;
        --ink: #171514;
        --secondary: #4a4340;
        --muted: #5e5552;
        --accent: #bf3f22;
        --accent-ink: #9e3118;
        --accent-soft: rgba(191, 63, 34, 0.10);
        --success: #16a34a;
        --error: #dc2626;
        --radius: 20px;
        --card-radius: 12px;
        --control-radius: 10px;
        --text-scale: 1;
        --ambient-shadow: 0 14px 36px rgba(15, 24, 19, 0.14), 0 2px 8px rgba(15, 24, 19, 0.06);
      }
      * { box-sizing: border-box; }
      *::selection { background: var(--accent-soft); color: var(--ink); }
      button, input { font: inherit; }
      [hidden] { display: none !important; }

      .essential-panel {
        --panel-x: 0px;
        --panel-y: 0px;
        --open-progress: 1;
        position: fixed;
        right: 8px;
        top: 20vh;
        width: min(376px, calc(100vw - 12px));
        display: flex;
        align-items: center;
        pointer-events: auto;
        transform: translate3d(var(--panel-x), var(--panel-y), 0);
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Hiragino Sans", "Yu Gothic UI", sans-serif;
        color: var(--ink);
        font-variant-numeric: tabular-nums;
      }

      .essential-handle {
        position: relative;
        z-index: 2;
        width: 30px;
        height: 60px;
        flex: 0 0 30px;
        display: grid;
        place-items: center;
        padding: 0;
        border: 1px solid var(--glass-edge);
        border-right: 0;
        border-radius: 14px 0 0 14px;
        background: var(--glass);
        color: var(--muted);
        backdrop-filter: blur(16px) saturate(150%);
        -moz-backdrop-filter: blur(16px) saturate(150%);
        box-shadow: -6px 8px 20px rgba(15, 24, 19, 0.08), inset 0 1px 0 var(--glass-highlight);
        cursor: grab;
        touch-action: none;
        transition: color .15s ease, background .15s ease;
      }
      .essential-handle:hover { color: var(--ink); }
      .essential-handle:active { cursor: grabbing; }
      .essential-handle:focus-visible,
      button:focus-visible,
      input:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }
      .essential-chevron {
        width: 18px;
        height: 18px;
        fill: none;
        stroke: currentColor;
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
        transform: rotate(calc((1 - var(--open-progress)) * 180deg));
      }

      .essential-card {
        position: relative;
        isolation: isolate;
        width: calc(100% - 30px);
        max-height: min(620px, calc(100dvh - 24px));
        overflow: hidden;
        display: flex;
        flex-direction: column;
        border-radius: var(--radius);
        border: 1px solid var(--glass-edge);
        background: var(--glass);
        backdrop-filter: blur(var(--glass-blur)) saturate(155%);
        -moz-backdrop-filter: blur(var(--glass-blur)) saturate(155%);
        box-shadow: var(--ambient-shadow), inset 0 1px 0 var(--glass-highlight);
      }

      .essential-header {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 16px 16px 12px;
      }
      .essential-orb {
        width: 36px;
        height: 36px;
        flex: 0 0 36px;
        display: grid;
        place-items: center;
        overflow: visible;
      }
      .essential-orb img {
        display: block;
        width: 36px;
        height: 36px;
        min-width: 36px;
        min-height: 36px;
        object-fit: contain;
        border: 0;
        filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.15));
      }
      .essential-brand {
        display: flex;
        align-items: baseline;
        gap: 8px;
        min-width: 0;
      }
      .essential-brand strong {
        font-size: 16px;
        font-weight: 600;
        letter-spacing: -0.02em;
        line-height: 1.2;
        color: var(--ink);
      }
      .essential-brand em {
        padding: 2px 6px;
        border-radius: 6px;
        background: var(--control);
        color: var(--muted);
        font-size: 11px;
        font-style: normal;
        font-weight: 500;
        line-height: 1.2;
      }
      .essential-icon-button {
        margin-left: auto;
        width: 32px;
        height: 32px;
        flex: 0 0 32px;
        display: grid;
        place-items: center;
        padding: 0;
        border: 1px solid var(--glass-edge);
        border-radius: var(--control-radius);
        background: var(--control);
        color: var(--secondary);
        cursor: pointer;
        transition: background .15s ease, color .15s ease;
      }
      .essential-icon-button:hover { background: var(--control-hover); color: var(--ink); }
      .essential-icon-button svg {
        width: 16px;
        height: 16px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.6;
        stroke-linecap: round;
        stroke-linejoin: round;
      }

      .essential-settings {
        margin: 0 16px 12px;
        padding: 12px;
        border-radius: var(--card-radius);
        background: var(--surface);
        border: 1px solid var(--glass-edge);
      }
      .essential-settings label {
        display: grid;
        gap: 6px;
        color: var(--ink);
        font-size: 12px;
        font-weight: 500;
      }
      .essential-key-input {
        width: 100%;
        border: 1px solid var(--glass-edge);
        border-radius: 8px;
        padding: 8px 10px;
        background: var(--control);
        color: var(--ink);
        font-size: 12px;
      }
      .essential-settings button {
        margin-top: 8px;
        width: 100%;
        height: 36px;
        border: 0;
        border-radius: 8px;
        color: #ffffff;
        background: var(--accent);
        cursor: pointer;
        font-size: 12px;
        font-weight: 600;
        transition: filter .15s ease;
      }
      .essential-settings button:hover { filter: brightness(1.06); }
      .essential-settings small {
        display: block;
        margin-top: 8px;
        color: var(--muted);
        font-size: 11px;
        line-height: 1.45;
      }

      .essential-actions {
        display: grid;
        grid-template-columns: 1fr;
        gap: 8px;
        padding: 0 16px 12px;
      }
      .essential-action-row {
        display: grid;
        grid-template-columns: 1fr 1.45fr;
        gap: 8px;
      }
      .essential-action-row:has([data-action="answer"][hidden]) {
        grid-template-columns: 1fr;
      }

      button {
        position: relative;
        touch-action: manipulation;
        transform-origin: var(--touch-x, 50%) var(--touch-y, 50%);
      }
      button::after {
        content: "";
        position: absolute;
        inset: 0;
        border-radius: inherit;
        pointer-events: none;
        opacity: 0;
        background: radial-gradient(circle at var(--touch-x, 50%) var(--touch-y, 50%), rgba(255, 255, 255, 0.24), transparent 70%);
        transition: opacity .15s ease;
      }
      button.is-pressed::after { opacity: 1; }

      .essential-actions button {
        min-height: 40px;
        padding: 0 12px;
        border-radius: var(--control-radius);
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        cursor: pointer;
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
        transition: background .15s ease, color .15s ease, border-color .15s ease, filter .15s ease;
      }
      .essential-actions button:disabled { opacity: 0.55; cursor: wait; }
      .essential-actions svg {
        width: 16px;
        height: 16px;
        flex: 0 0 16px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.75;
        stroke-linecap: round;
        stroke-linejoin: round;
      }

      .essential-primary {
        border: 1px solid transparent;
        color: #ffffff;
        background: var(--accent);
        box-shadow: 0 2px 6px rgba(15, 24, 19, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.16);
      }
      .essential-primary:hover:not(:disabled) { filter: brightness(1.06); }

      .essential-secondary {
        border: 1px solid var(--glass-edge);
        color: var(--ink);
        background: var(--surface);
        box-shadow: 0 1px 2px rgba(15, 24, 19, 0.04);
      }
      .essential-secondary:hover:not(:disabled) { background: var(--selected); border-color: rgba(20, 32, 24, 0.18); }

      .essential-auto-mode {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        min-height: 38px;
        padding: 6px 12px;
        border: 1px solid var(--glass-edge);
        border-radius: var(--control-radius);
        color: var(--ink);
        background: var(--control);
        cursor: pointer;
        transition: background .15s ease, border-color .15s ease;
      }
      .essential-auto-mode:hover { background: var(--control-hover); }
      .essential-auto-mode:has(input:checked) {
        background: var(--accent-soft);
        border-color: rgba(191, 63, 34, 0.28);
      }
      .essential-auto-label {
        display: flex;
        align-items: baseline;
        gap: 8px;
      }
      .essential-auto-mode strong {
        font-size: 12.5px;
        font-weight: 600;
        color: var(--ink);
      }
      .essential-auto-mode small {
        font-size: 11px;
        font-weight: 400;
        color: var(--muted);
      }
      .essential-auto-mode:has(input:checked) strong { color: var(--accent-ink); }
      .essential-auto-mode input {
        position: absolute;
        opacity: 0;
        width: 34px;
        height: 20px;
        right: 12px;
        margin: 0;
        cursor: pointer;
      }
      .essential-auto-mode input:disabled { cursor: wait; }
      .essential-switch {
        position: relative;
        width: 34px;
        height: 20px;
        flex: 0 0 34px;
        border-radius: 999px;
        background: rgba(20, 32, 24, 0.22);
        transition: background .18s ease;
      }
      .essential-switch::after {
        content: "";
        position: absolute;
        top: 2px;
        left: 2px;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: #ffffff;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
        transition: transform .18s cubic-bezier(0.22, 1, 0.36, 1);
      }
      .essential-auto-mode input:checked + .essential-switch { background: var(--accent); }
      .essential-auto-mode input:checked + .essential-switch::after { transform: translateX(14px); }
      .essential-auto-mode input:focus-visible + .essential-switch {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }

      .essential-status {
        margin: 0 16px 8px;
        min-height: 18px;
        display: flex;
        align-items: flex-start;
        gap: 8px;
        color: var(--muted);
        font-size: 11.5px;
        line-height: 1.4;
      }
      .essential-status::before {
        content: "";
        width: 6px;
        height: 6px;
        flex: 0 0 6px;
        margin-top: 5px;
        border-radius: 50%;
        background: var(--muted);
      }
      .essential-status[data-kind="success"]::before { background: var(--success); }
      .essential-status[data-kind="error"]::before { background: var(--error); }
      .essential-status[data-kind="working"]::before { background: var(--accent); }

      .essential-output {
        margin: 0 16px;
        padding: 14px;
        min-height: 96px;
        max-height: 280px;
        flex: 1 1 auto;
        overflow: auto;
        border-radius: var(--card-radius);
        border: 1px solid var(--glass-edge);
        background: var(--surface);
        color: var(--ink);
        font-size: calc(13px * var(--text-scale));
        line-height: 1.7;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        scrollbar-width: thin;
        scrollbar-color: var(--glass-edge) transparent;
      }
      .essential-answer-line strong {
        color: var(--accent-ink);
        font-weight: 700;
      }

      footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 12px 16px 14px;
        color: var(--muted);
        font-size: 11px;
        line-height: 1.2;
      }
      .essential-privacy {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      footer .essential-lock {
        width: 13px;
        height: 13px;
        flex: 0 0 13px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.6;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      footer strong {
        color: var(--secondary);
        font-size: 11px;
        font-weight: 500;
        white-space: nowrap;
      }

      [data-essential-picked="true"] {
        outline: 2px solid var(--accent) !important;
        outline-offset: 3px !important;
        border-radius: 7px !important;
        transition: outline-color .2s ease !important;
      }

      @media (prefers-color-scheme: dark) {
        :host {
          --glass: rgba(24, 22, 22, 0.86);
          --glass-edge: rgba(255, 255, 255, 0.14);
          --glass-highlight: rgba(255, 255, 255, 0.12);
          --surface: rgba(17, 15, 15, 0.94);
          --control: rgba(255, 255, 255, 0.075);
          --control-hover: rgba(255, 255, 255, 0.13);
          --selected: rgba(255, 255, 255, 0.16);
          --ink: #f4f1f0;
          --secondary: #cbc3c0;
          --muted: #a69c98;
          --accent: #c44224;
          --accent-ink: #ff9478;
          --accent-soft: rgba(255, 148, 120, 0.16);
          --success: #4cc38a;
          --error: #f06568;
          --ambient-shadow: 0 16px 40px rgba(0, 0, 0, 0.42);
        }
        .essential-secondary:hover:not(:disabled) { border-color: rgba(255, 255, 255, 0.24); }
        .essential-auto-mode:has(input:checked) { border-color: rgba(255, 148, 120, 0.36); }
        .essential-switch { background: rgba(255, 255, 255, 0.24); }
      }

      @supports not (backdrop-filter: blur(1px)) {
        :host { --glass: rgba(246, 248, 247, 0.98); }
      }
      @media (prefers-color-scheme: dark) {
        @supports not (backdrop-filter: blur(1px)) {
          :host { --glass: #1a1d1c; }
        }
      }
      @media (prefers-reduced-transparency: reduce) {
        :host { --glass: #f6f8f7; --surface: #ffffff; --glass-blur: 0px; }
      }
      @media (prefers-color-scheme: dark) and (prefers-reduced-transparency: reduce) {
        :host { --glass: #191c1b; --surface: #111312; }
      }
      @media (forced-colors: active) {
        .essential-card, .essential-output, button {
          background: Canvas;
          color: CanvasText;
          border: 1px solid CanvasText;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after {
          animation: none !important;
          transition-duration: .01ms !important;
        }
      }
    </style>`;
  }
})();
