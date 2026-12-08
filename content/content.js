/**
 * content.js
 * Core content script for Rain Classroom pages.
 */

let monitoringActive = false;
let currentMaxIndex = -1;
const visitedQuizIndexes = new Set();
const questions = new Map();
let monitorIntervalId = null;
let keepalivePort = null;
let keepaliveTimerId = null;
let pageMutationObserver = null;
let nextCheck = null;
let lessonKey = '';
let logWrites = Promise.resolve();

let config = {
  apiKey: '',
  baseUrl: 'https://llmapi.paratera.com/v1/',
  model: 'GLM-4.6V',
  submitThreshold: 20,
  soundEnabled: true,
  alertCooldown: 10,
  pollInterval: 1500,
};

const MAX_LOGS = 50;
let extensionContextValid = true;

function handleExtensionContextError(error) {
  const message = String(error?.message || error || '');
  const invalidated = message.includes('Extension context invalidated')
    || message.includes('context invalidated');

  if (invalidated) {
    extensionContextValid = false;
    monitoringActive = false;
    if (monitorIntervalId) {
      clearInterval(monitorIntervalId);
      monitorIntervalId = null;
    }
    disconnectKeepalivePort();
  }

  return invalidated;
}

function canUseChromeApi() {
  if (!extensionContextValid) return false;

  try {
    return typeof chrome !== 'undefined' && !!chrome.runtime?.id;
  } catch (e) {
    handleExtensionContextError(e);
    return false;
  }
}

async function safeStorageGet(keys) {
  if (!canUseChromeApi()) {
    if (typeof keys === 'string') return {};
    return keys && typeof keys === 'object' ? keys : {};
  }

  try {
    return await chrome.storage.local.get(keys);
  } catch (e) {
    if (handleExtensionContextError(e)) {
      if (typeof keys === 'string') return {};
      return keys && typeof keys === 'object' ? keys : {};
    }
    throw e;
  }
}

async function safeStorageSet(value) {
  if (!canUseChromeApi()) return false;

  try {
    await chrome.storage.local.set(value);
    return true;
  } catch (e) {
    if (handleExtensionContextError(e)) return false;
    throw e;
  }
}

async function safeRuntimeSendMessage(message) {
  if (!canUseChromeApi()) {
    return { error: 'extension_context_invalidated' };
  }

  try {
    return await chrome.runtime.sendMessage(message);
  } catch (e) {
    if (handleExtensionContextError(e)) {
      return { error: 'extension_context_invalidated' };
    }
    throw e;
  }
}

function log(msg) {
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const entry = `[${time}] ${msg}`;
  console.log(`[RainClassroom AI] ${entry}`);

  if (!canUseChromeApi()) return;

  logWrites = logWrites.then(() => safeStorageGet({ logs: [] }))
    .then((data) => {
      const logs = Array.isArray(data.logs) ? data.logs : [];
      logs.push(entry);
      if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
      return safeStorageSet({ logs });
    })
    .catch((e) => {
      handleExtensionContextError(e);
    });
}

let audioCtx = null;

function setSoundEnabled(value) {
  config.soundEnabled = value !== false;
  if (!config.soundEnabled && audioCtx) {
    void audioCtx.close().catch(() => {});
    audioCtx = null;
  }
}

function getAudioContext() {
  if (!audioCtx || audioCtx.state === 'closed') {
    audioCtx = new AudioContext();
  }
  return audioCtx;
}

function beep(frequency, durationMs) {
  if (!config.soundEnabled) return;
  try {
    const ctx = getAudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = frequency;
    osc.type = 'square';
    gain.gain.value = 0.3;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    setTimeout(() => osc.stop(), durationMs);
  } catch (e) {
    // Ignore audio failures.
  }
}

function alertMe() {
  beep(1200, 600);
}

function parseTimeToSeconds(timeStr) {
  const text = (timeStr || '').normalize('NFKC').trim();
  const clock = text.match(/(?:(\d+)\s*:\s*)?(\d+)\s*:\s*(\d{1,2})(?!\d)/);
  if (clock) return Number(clock[1] || 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  const units = text.match(/(?:(\d+)\s*小时\s*)?(?:(\d+)\s*分(?:钟)?\s*)?(\d+)\s*(?:秒|s\b)/i);
  if (units) return Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3]);
  const minutes = text.match(/(\d+)\s*分(?:钟)?/);
  return minutes ? Number(minutes[1]) * 60 : null;
}

const PENDING_QUIZ_CARD_TEXT = /未完成|未作答|未提交|作答中|答题中/;

function updatePptView() {
  try {
    const slides = [...document.querySelectorAll('div[class*="timeline__item--wrap"][data-index]')];
    if (!slides.length) return false;

    const items = slides
      .map((slide) => ({ slide, idx: parseInt(slide.getAttribute('data-index') || '-1', 10) }))
      .filter((item) => item.idx >= 0)
      .sort((a, b) => a.idx - b.idx);
    if (!items.length) return false;

    const latest = items[items.length - 1];
    if (latest.idx <= currentMaxIndex) return false;

    // If multiple slides arrived (e.g. after background wake or teacher flipped quickly),
    // prioritize any skipped uncompleted quiz card before jumping to the latest slide.
    const pendingQuiz = items.find((item) => {
      if (item.idx <= currentMaxIndex || visitedQuizIndexes.has(item.idx)) return false;
      const text = getNodeText(item.slide);
      return PENDING_QUIZ_CARD_TEXT.test(text) && !DONE_TEXT.test(text);
    });

    const target = pendingQuiz || latest;
    if (pendingQuiz) {
      visitedQuizIndexes.add(target.idx);
      log(`Found pending quiz slide: ${target.idx}${target.idx < latest.idx ? ` (latest: ${latest.idx})` : ''}`);
    } else {
      log(`Found new PPT slide: ${target.idx}`);
    }
    target.slide.scrollIntoView({ block: 'center' });
    currentMaxIndex = target.idx;
    target.slide.click();
    scheduleCheck();
    return true;
  } catch (e) {
    // Ignore transient DOM errors.
  }
  return false;
}

function getNodeText(el) {
  const raw = el?.isConnected ? (el.innerText || el.textContent) : el?.textContent;
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

function toAbsoluteUrl(url) {
  if (!url) return '';

  try {
    return new URL(url, location.href).href;
  } catch (e) {
    return '';
  }
}

function collectQuestionPayload(container, choices) {
  const getImageUrl = (node) => toAbsoluteUrl(
    node?.currentSrc
      || node?.getAttribute?.('src')
      || node?.getAttribute?.('href')
      || node?.getAttribute?.('xlink:href')
  );

  const coverNode = container.querySelector('img.cover');
  const fallbackNode = container.querySelector('img[src], image[href]');
  const imageUrl = getImageUrl(coverNode) || getImageUrl(fallbackNode);
  const imageUrls = imageUrl ? [imageUrl] : [];

  const options = choices.map(({ key, text }) => ({ key, text }));

  // Keep the stem stable when the timer, answer panel or selected options change.
  const clone = container.cloneNode(true);
  clone.querySelectorAll('.time-box, .submission-status, [role="status"], [role="alert"], [role="dialog"], dialog, button, [role="button"], [class*="submit-btn"], textarea, input, [contenteditable], .blanks__wrap, ' + OPTION_SELECTOR + ', ' + NON_ANSWER_AREA).forEach(el => el.remove());
  const text = getNodeText(clone).slice(0, 1500);

  return {
    text,
    options,
    imageUrls,
  };
}

function getLessonKey() {
  const url = new URL(location.href);
  const [route, hashQuery] = url.hash.slice(1).split('?');
  const ids = [...url.searchParams, ...new URLSearchParams(hashQuery)]
    .filter(([name]) => /^(lesson|classroom|class|course)_?id$/i.test(name)).sort();
  if (ids.length) return JSON.stringify([url.origin, ids]);
  return JSON.stringify([url.pathname, route.startsWith('/') ? route : '']);
}

function questionKey(container, payload) {
  const owner = container.closest('[data-question-id], [data-problem-id]')
    || container.querySelector('[data-question-id], [data-problem-id]');
  const id = owner?.dataset.questionId || owner?.dataset.problemId;
  if (id) return JSON.stringify([lessonKey, 'question', id]);

  const slide = container.closest('[data-slide-id], [data-index]');
  const slideId = slide?.dataset.slideId || slide?.dataset.index;
  const position = slideId ?? (payload.text || payload.imageUrls.length ? '' : currentMaxIndex);
  return JSON.stringify([lessonKey, position, payload.text, payload.imageUrls, payload.options]);
}

function scheduleCheck() {
  if (!monitoringActive || nextCheck !== null) return;
  nextCheck = setTimeout(() => {
    nextCheck = null;
    monitorTick();
  }, 75);
}

function ensurePageContextObserver() {
  if (pageMutationObserver) return;
  pageMutationObserver = new MutationObserver(scheduleCheck);
  pageMutationObserver.observe(document.documentElement, {
    childList: true, characterData: true, subtree: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'disabled', 'readonly', 'inert', 'aria-disabled', 'aria-hidden', 'aria-current', 'aria-selected', 'role', 'data-option', 'src', 'data-index', 'data-question-id', 'data-problem-id'],
  });
}

function setFormControlValue(el, value) {
  if (!el) return false;

  const nextValue = value == null ? '' : String(value);
  el.scrollIntoView({ block: 'center' });
  el.focus();

  if (el.isContentEditable) {
    el.textContent = '';
    const inserted = typeof document.execCommand === 'function'
      ? document.execCommand('insertText', false, nextValue)
      : false;
    if (!inserted) {
      el.textContent = nextValue;
    }
  } else {
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

    if (setter) {
      setter.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
  }

  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

function getBlankInputs(root) {
  const blanks = answerElements(root, BLANK_INPUT_SELECTOR).filter(writable);
  if (blanks.every(el => /^\d+$/.test(el.dataset.index))) {
    blanks.sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
  }
  return blanks;
}

function splitBlankAnswers(answer, blankCount) {
  let parts = answer;
  if (typeof answer === 'string') {
    const text = answer.trim();
    if (blankCount === 1) return text ? [text] : null;

    const body = text.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1').trim();
    if (body.startsWith('[')) {
      try {
        parts = JSON.parse(body);
      } catch {
        return null;
      }
    } else {
      // Older prompts and some models return a delimited list.
      const separator = [/(?:\r?\n[ \t]*)+/, /[|｜]/, /[；;]/, /[，,]/, /、/].find(pattern => pattern.test(body));
      if (!separator) return null;
      parts = body.split(separator).map(item => item.trim());
      const labels = parts.map(item => item.match(/^(\d+)(?:[.．](?!\d)|[、)）])\s*/));
      if (labels.every((match, i) => match && Number(match[1]) === i + 1)) {
        parts = parts.map((item, i) => item.slice(labels[i][0].length));
      }
    }
  }

  if (!Array.isArray(parts) || parts.length !== blankCount) return null;
  const answers = parts.map(item =>
    typeof item === 'string' || Number.isFinite(item) ? String(item).trim() : ''
  );
  return answers.every(Boolean) ? answers : null;
}

const SLIDE_SELECTOR = 'section[class*="slide__wrap"]';
// Rain Classroom locators from the archived extension's content/content.js.
const OPTION_SELECTOR = 'p[data-option]';
const ACTION_SELECTOR = 'div.submit-btn, p[class*="submit-btn"], div[class*="submit-btn"], span[class*="submit-btn"], a[class*="submit-btn"], button, [role="button"]';
const BLANK_INPUT_SELECTOR = 'textarea.blank_input, .blanks__wrap textarea, .blanks__wrap input[type="text"], textarea[data-index], input[data-index][type="text"]';
const SUBJECTIVE_INPUT_SELECTORS = [
  'textarea.submission-textarea', 'textarea[placeholder*="答案"]:not(.blank_input)',
  'textarea:not(.blank_input)', 'input[type="text"][placeholder*="答案"]:not(.blank_input)',
  '[contenteditable="true"][role="textbox"]', '[contenteditable="true"]',
];
const NON_ANSWER_AREA = 'nav, [role="navigation"], [role="toolbar"], [role="search"], [hidden], [aria-hidden="true"], [inert]';
const DONE_TEXT = /已完成|已提交|已作答|提交成功/;
const CLOSED_TEXT = /已截止|已结束|已关闭|已过期|作答结束|答题结束|时间已到|停止作答/;
const WAIT_TEXT = /未开始|未开放|未开启|未发布|未到(?:作答|答题)时间|即将开始|待开始|待发布|等待(?:中|老师|教师|发布|开始|开放)|距.{0,8}开始/;
const FAILURE_TEXT = /提交失败|提交出错|提交未成功|重试提交/;

function visible(el) {
  return el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible' &&
    (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
}

function enabled(el) {
  if (!el || el.closest(':disabled, [disabled], [aria-disabled="true"], [inert], .disabled, .disable, .is-disabled, [class*="--disabled"]')) {
    return false;
  }
  return getComputedStyle(el).pointerEvents !== 'none';
}

function needsCanClass(el) {
  return Boolean(el && el.matches('.slide__shape.submit-btn') && isSubmitButton(el) && !el.classList.contains('can'));
}

function triggerClick(el) {
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const clientX = rect.left + rect.width / 2;
  const clientY = rect.top + rect.height / 2;
  const mouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX, clientY };
  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(new PointerEvent('pointerdown', { ...mouseOpts, pointerId: 1, isPrimary: true }));
  }
  el.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(new PointerEvent('pointerup', { ...mouseOpts, buttons: 0, pointerId: 1, isPrimary: true }));
  }
  el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, buttons: 0 }));
  el.click();
}

function describeSubmitBlock(el) {
  if (!el) return '未找到提交按钮';
  if (!enabled(el)) return `按钮不可用(class=${el.className || '无'})`;
  if (!visible(el)) return `按钮不可见(class=${el.className || '无'})`;
  const rect = el.getBoundingClientRect();
  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return `按钮在视口外(${Math.round(rect.left)},${Math.round(rect.top)})`;
  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  if (!hit) return '视口未命中元素';
  if (!el.contains(hit)) return `被遮挡(${hit.tagName.toLowerCase()}${hit.className ? '.' + String(hit.className).trim().replace(/\s+/g, '.') : ''})`;
  return `class=${el.className || '无'}`;
}

function clickable(el, reveal = false) {
  if (!enabled(el) || !visible(el)) return false;
  const rect = el.getBoundingClientRect();
  if (document.hidden && (!innerWidth || !innerHeight)) {
    return rect.width > 0 && rect.height > 0;
  }
  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
  if (right <= left || bottom <= top) {
    if (!reveal || !rect.width || !rect.height) return false;
    el.scrollIntoView({ block: 'nearest' });
    return clickable(el);
  }
  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  return hit ? el.contains(hit) : document.hidden;
}

function writable(el) {
  return enabled(el) && !el.readOnly && el.getAttribute('aria-readonly') !== 'true';
}

function answerElements(root, selector) {
  return [...root.querySelectorAll(selector)].filter(el => visible(el) && !el.closest(NON_ANSWER_AREA) &&
    (!root.matches(SLIDE_SELECTOR) || el.closest(SLIDE_SELECTOR) === root));
}

function getChoices(root) {
  return answerElements(root, OPTION_SELECTOR).map(el => ({
    el, key: el.getAttribute('data-option').trim().toUpperCase(),
    text: getNodeText(el), available: clickable(el),
  })).filter(option => option.key);
}

function isSubmitButton(el) {
  const text = getNodeText(el).replace(/\s+/g, '');
  return !DONE_TEXT.test(text) && !/提交中|正在提交/.test(text) &&
    (text.includes('提交答案') || /^(?:确认|重新|重试)?提交$/.test(text));
}

function findEditor(root) {
  for (const selector of SUBJECTIVE_INPUT_SELECTORS) {
    const editors = answerElements(root, selector).filter(el => writable(el) &&
      !/笔记|评论|聊天|搜索|notes?|comments?|chat|search/i.test([el.placeholder, el.name, el.getAttribute('aria-label')].join(' ')));
    if (editors.length) return editors.length === 1 ? editors[0] : null;
  }
  return null;
}

function answerControls(root) {
  const buttons = answerElements(root, ACTION_SELECTOR).filter(el => !el.closest(OPTION_SELECTOR));
  // A wrapper around a disabled submit button must not count as a second, enabled button.
  const submits = buttons.filter(isSubmitButton).filter(el => !buttons.some(child =>
    child !== el && el.contains(child) && isSubmitButton(child)));
  const submit = submits.find(el => clickable(el) && !needsCanClass(el))
    || submits.find(el => enabled(el) && !needsCanClass(el))
    || submits.find(el => clickable(el))
    || submits.find(enabled);
  const reply = buttons.find(el => /作答|回答/.test(getNodeText(el)) && !DONE_TEXT.test(getNodeText(el)) &&
    !isSubmitButton(el) && clickable(el));
  const choices = getChoices(root);
  const blanks = getBlankInputs(root);
  const editor = blanks.length ? null : findEditor(root);
  return { choices, blanks, editor, buttons, submit, reply };
}

// The archived subjective-answer flow searched the document after clicking 作答.
// Associate an external form only with newly visible controls from that specific opening.
function externalEditors() {
  return answerElements(document.body, [BLANK_INPUT_SELECTOR, ...SUBJECTIVE_INPUT_SELECTORS].join(', '))
    .filter(el => !el.closest(SLIDE_SELECTOR) && writable(el));
}

function openedAnswerPanel(container, alreadyVisible) {
  if (!alreadyVisible) return container;
  const panels = new Set();
  for (const editor of externalEditors()) {
    if (alreadyVisible.has(editor)) continue;
    for (let parent = editor.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (parent.querySelector(SLIDE_SELECTOR)) break;
      if (answerElements(parent, ACTION_SELECTOR).some(isSubmitButton)) {
        panels.add(parent);
        break;
      }
    }
  }
  return panels.size === 1 ? [...panels][0] : container;
}

function controlValue(el) {
  return el.isContentEditable ? el.textContent : el.value;
}

function isOptionSelected(el) {
  const native = el.querySelector('input[type="checkbox"], input[type="radio"]');
  if (native) return native.checked;
  for (const attr of ['aria-checked', 'aria-selected']) {
    if (el.hasAttribute(attr)) return el.getAttribute(attr) === 'true';
  }
  if (el.matches('.selected, .active, [class*="--selected"]')) return true;
  return el.matches('.slide__shape.options-label') ? false : null;
}

function report(state, message) {
  if (state.message === message) return;
  state.message = message;
  log(state.label + ' · ' + message);
}

function fillAnswer(state, view) {
  if (state.type === 'objective') {
    for (const letter of state.answer) {
      const choice = view.choices.find(item => item.key === letter);
      if (!choice) return false;
      const option = choice.el;
      const selected = isOptionSelected(option);
      const clickedAt = state.selected.get(letter);
      if (selected || (selected === null && clickedAt !== undefined)) continue;
      if (!clickable(option, true)) return false;
      if (clickedAt !== undefined && Date.now() - clickedAt < 1000) return false;
      state.selected.set(letter, Date.now());
      triggerClick(option);
      scheduleCheck();
      return false; // Re-read the current form before the next click.
    }
    return true;
  }
  const fields = state.type === 'blank' ? view.blanks : [view.editor].filter(Boolean);
  if (!fields.length) return false;
  const answers = state.type === 'blank' ? state.answer : [state.answer];
  if (fields.length !== answers.length) return false;
  let changed = false;
  for (let i = 0; i < fields.length; i++) {
    if (controlValue(fields[i]) !== answers[i]) {
      setFormControlValue(fields[i], answers[i]);
      changed = true;
    }
  }
  if (changed) scheduleCheck();
  return !changed;
}

function buildPrompt(questionType, blankCount) {
  if (questionType === 'objective') {
    return '请仔细阅读图中的题目。直接输出正确答案的字母。单选只输出 1 个字母，多选输出连续字母，如 AB 或 BCD。不要输出解析或其他多余文字。';
  }

  if (questionType === 'blank') {
    if (blankCount === 1) return '这是一道单空填空题。请只输出该空的完整答案。';
    return `这是一道填空题，共有 ${blankCount} 个空。请按空位顺序输出一个包含 ${blankCount} 个字符串的 JSON 数组，每个字符串是对应一空的完整答案。仅输出数组，不要加序号或解析。`;
  }

  return '这是一道主观题。请阅读图中的题目并直接给出最终答案。只输出答案文本，不要附加解析、说明或客套话。不要再专有名词后面加英文，字数一定控制在30字以内';
}

function readQuestion(container) {
  const local = answerControls(container);
  const box = answerElements(container, '.time-box')[0];
  if (!box && !local.choices.some(choice => choice.available) && !clickable(local.submit) && !questions.size) return null;
  const rawTime = getNodeText(box);
  const seconds = parseTimeToSeconds(rawTime);
  const statusSelector = '[role="status"], [role="alert"], .submission-status';
  const localStatus = [rawTime, ...local.buttons.map(getNodeText), ...answerElements(container, statusSelector).map(getNodeText)].join(' ');
  const payload = collectQuestionPayload(container, local.choices);
  const key = questionKey(container, payload);
  const state = questions.get(key);
  const panel = openedAnswerPanel(container, state?.openedReply);
  const controls = panel === container ? local : answerControls(panel);
  const status = panel === container ? localStatus : [localStatus, ...controls.buttons.map(getNodeText),
    ...answerElements(panel, statusSelector).map(getNodeText)].join(' ');

  // Keep the archived .time-box path independent of the two untimed admission signals.
  const hasOption = controls.choices.some(option => option.available);
  const hasSubmit = clickable(controls.submit, !box && !hasOption && !!state?.answer);
  const signal = box && !DONE_TEXT.test(rawTime) ? '倒计时框'
    : hasOption ? '可点击选项' : hasSubmit ? '可点击提交按钮' : '';
  if (!signal && !(state && (DONE_TEXT.test(status) || CLOSED_TEXT.test(status)))) return null;

  let type;
  if (hasOption || (controls.choices.length && (box || state?.selected.size))) {
    type = 'objective';
  } else if (controls.blanks.length) {
    type = 'blank';
  } else if (!controls.editor && (local.reply || state?.openedReply || controls.choices.length)) {
    type = null; // Open the verified reply control before deciding blank vs. subjective.
  } else {
    type = 'subjective'; // Archived fallback for an admitted question.
  }
  payload.options = type === 'objective' ? controls.choices.filter(o => box || enabled(o.el)).map(({ key, text }) => ({ key, text })) : [];
  payload.type = type;
  // The archived objective submitter also uses a div with submit-btn in its class.
  // This fallback is an action for an identified choice question, never a detection signal.
  const submit = controls.submit || (type === 'objective' && controls.buttons.find(el =>
    el.matches('div[class*="submit-btn"]') && /^(?:确认|确定)?$/.test(getNodeText(el)) && enabled(el)));
  return { ...controls, submit, type, reply: local.reply, signal, container, rawTime, status, payload, key, seconds };
}

async function solveQuestion(state, view) {
  state.loading = true;
  state.attempts++;
  const timeoutMs = WAIT_TEXT.test(view.status) ? 60000 : Math.min(60000, (view.seconds ?? 60) * 1000);
  log(state.label + ' · 通过' + view.signal + '识别到' + ({objective: '选择题', blank: '填空题', subjective: '主观题'})[view.type]
    + '，开始请求 AI。计时显示：' + (view.rawTime || '无'));
  try {
    const result = await safeRuntimeSendMessage({
      type: 'askLLM', questionKey: view.key, question: view.payload,
      prompt: buildPrompt(view.type, view.blanks.length), timeoutMs,
    });
    if (questions.get(view.key) !== state || state.phase === 'confirmed') return;
    if (result?.error) {
      if (result.retryable === false) state.attempts = 2;
      throw new Error(result.message || result.error);
    }
    const raw = result?.answer;
    if (!raw || (typeof raw === 'string' && !raw.trim())) throw new Error('AI 返回空答案');
    if (view.type === 'blank') {
      state.answer = splitBlankAnswers(raw, view.blanks.length);
    } else if (view.type === 'objective') {
      const letters = String(raw).trim().toUpperCase().replace(/^(?:正确)?(?:答案|选项)[为是：:\s]*/, '').replace(/[。.]$/, '');
      const choices = [...new Set(letters.replace(/[\s,，、]/g, ''))];
      if (choices.length && choices.every(c => view.payload.options.some(o => o.key === c))) state.answer = choices;
    } else {
      state.answer = String(raw).trim();
    }
    if (!state.answer) {
      state.attempts = 2;
      report(state, 'AI 答案与题目选项或空位不匹配，已跳过自动提交。');
      return;
    }
    const timing = [
      Number.isFinite(result.imageDownloadMs) ? '取图 ' + result.imageDownloadMs + 'ms' : '',
      Number.isFinite(result.llmMs) ? '接口 ' + result.llmMs + 'ms' : '',
    ].filter(Boolean).join('，');
    log(state.label + ' · AI 答案：' + JSON.stringify(state.answer) + (timing ? '（' + timing + '）' : ''));
  } catch (error) {
    if (questions.get(view.key) !== state) return;
    state.retryAt = Date.now() + 1000;
    report(state, 'AI 请求失败：' + error.message + (state.attempts < 2 ? '。题目仍开放时重试一次。' : '。已停止本题请求。'));
  } finally {
    state.loading = false;
    scheduleCheck();
  }
}

function advanceQuestion(view) {
  let state = questions.get(view.key);
  if (DONE_TEXT.test(view.status)) {
    if (state && state.phase !== 'confirmed') {
      state.phase = 'confirmed';
      report(state, '页面已确认作答完成。');
    }
    return;
  }
  if (state?.phase === 'confirmed') return;
  if (CLOSED_TEXT.test(view.status) || view.seconds === 0) {
    if (state) report(state, '题目已截止，未收到完成确认。计时显示：' + (view.rawTime || '无'));
    return;
  }
  if (state?.phase === 'clicked') {
    const stillSlideSubmit = Boolean(
      view.submit?.matches('.slide__shape.submit-btn')
        && !/重新提交|修改答案/.test(getNodeText(view.submit))
        && (view.submit.classList.contains('can') || state.clickedWithoutCan)
    );
    const maxAttempts = stillSlideSubmit ? 3 : 2;
    // An unchanged generic form is not proof of failure, but Rain Classroom clears .can once a click is accepted.
    if ((!FAILURE_TEXT.test(view.status) && !stillSlideSubmit) || state.submitAttempts >= maxAttempts || Date.now() < state.retryAt) return;
    state.phase = 'filled';
  }
  if (!view.type && !view.reply && !enabled(view.submit)) return;
  if (!state || (view.type && (state.type !== view.type || state.blankCount !== view.blanks.length))) {
    const label = view.container.dataset.questionId || view.payload.text.slice(0, 28)
      || 'PPT ' + (view.container.dataset.index ?? currentMaxIndex);
    state = { label, type: view.type, blankCount: view.blanks.length, selected: new Map(), phase: 'new',
      attempts: 0, submitAttempts: 0, retryAt: 0, lastAlert: 0, openedReply: state?.openedReply };
    questions.set(view.key, state);
  }

  const waiting = WAIT_TEXT.test(view.status);
  if (!view.type) {
    if (!waiting && view.reply && !state.openedReply) {
      state.openedReply = new Set(externalEditors());
      triggerClick(view.reply);
      scheduleCheck();
    }
    report(state, '已识别作答入口，等待选项或输入框显示。');
    return;
  }
  if (!state.answer) {
    if (config.apiKey && !state.loading && state.attempts < 2 && Date.now() >= state.retryAt &&
        (!waiting || state.attempts === 0)) void solveQuestion(state, view);
    return;
  }
  if (Date.now() - state.lastAlert > config.alertCooldown * 1000) {
    alertMe();
    state.lastAlert = Date.now();
  }
  if (waiting) {
    report(state, '答案已就绪，等待题目开放。');
    return;
  }
  if (view.seconds !== null && view.seconds > config.submitThreshold) {
    report(state, '答案已就绪，等待剩余时间达到 ' + config.submitThreshold + ' 秒。');
    return;
  }
  if (view.seconds === null && !clickable(view.submit) && !view.choices.some(choice => choice.available)) {
    report(state, '答案已就绪，等待可读倒计时或可点击的作答控件。');
    return;
  }
  if (!fillAnswer(state, view)) return;
  if (state.phase !== 'filled') {
    state.phase = 'filled';
    if (!state.filledAt) state.filledAt = Date.now();
    report(state, '本题答案已填入。');
  }
  const waitedMs = Date.now() - (state.filledAt || Date.now());
  const waitingForCan = needsCanClass(view.submit);
  if (waitingForCan && waitedMs < 1500) {
    report(state, '答案已填，等待提交按钮激活（等待 .can）。');
    return;
  }
  const submitClickable = clickable(view.submit, true);
  const canForceSlideClick = Boolean(
    view.submit?.matches('.slide__shape.submit-btn') && enabled(view.submit) && visible(view.submit) && waitedMs >= 1500
  );
  if (!submitClickable && !canForceSlideClick) {
    report(state, '答案已填，等待提交按钮可用（' + describeSubmitBlock(view.submit) + '）。');
    return;
  }
  state.phase = 'clicked';
  state.clickedWithoutCan = waitingForCan;
  state.submitAttempts++;
  state.retryAt = Date.now() + 1500;
  triggerClick(view.submit);
  const notes = [];
  if (state.submitAttempts > 1) notes.push(`第 ${state.submitAttempts} 次`);
  if (waitingForCan) notes.push('无 .can 强点');
  if (!submitClickable && canForceSlideClick) notes.push('忽略遮挡强点');
  const noteText = notes.length ? `（${notes.join('，')}）` : '';
  report(state, '已点击提交' + noteText + '，等待页面确认。计时显示：' + (view.rawTime || '无'));
  beep(2000, 200);
  scheduleCheck();
}

function currentSlide() {
  const slides = [...document.querySelectorAll(SLIDE_SELECTOR)].filter(el => visible(el) && !el.closest(NON_ANSWER_AREA));
  if (slides.length < 2) return slides[0];
  const indexed = slides.find(el => currentMaxIndex >= 0 && el.closest('[data-index]')?.dataset.index === String(currentMaxIndex));
  if (indexed) return indexed;
  for (const box of document.querySelectorAll('.time-box')) {
    const owner = box.closest(SLIDE_SELECTOR);
    const rect = box.getBoundingClientRect();
    if (slides.includes(owner) && visible(box) && !DONE_TEXT.test(getNodeText(box)) &&
        rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth) return owner;
  }
  // Some carousels keep neighbouring pages mounted offscreen.
  let best, largest = 0;
  for (const slide of slides) {
    const rect = slide.getBoundingClientRect();
    const width = Math.max(0, Math.min(innerWidth, rect.right) - Math.max(0, rect.left));
    const height = Math.max(0, Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top));
    if (width * height > largest) {
      best = slide;
      largest = width * height;
    }
  }
  return best;
}

function hasActiveQuestion(view) {
  if (!view) return false;
  if (DONE_TEXT.test(view.status) || CLOSED_TEXT.test(view.status) || view.seconds === 0) return false;
  const state = questions.get(view.key);
  if (!state) return true;
  if (state.phase === 'confirmed') return false;
  if (!state.answer && !state.loading && state.attempts >= 2) return false;
  if (state.phase === 'clicked' && Date.now() >= state.retryAt + 3000) return false;
  return true;
}

function connectKeepalivePort() {
  if (!monitoringActive || !canUseChromeApi() || typeof chrome.runtime?.connect !== 'function') return;
  if (keepalivePort) return;
  try {
    const port = chrome.runtime.connect({ name: 'monitor-keepalive' });
    keepalivePort = port;
    port.onDisconnect.addListener(() => {
      if (keepalivePort === port) keepalivePort = null;
      if (monitoringActive && canUseChromeApi()) {
        setTimeout(connectKeepalivePort, 1000);
      }
    });
  } catch (e) {
    handleExtensionContextError(e);
  }
}

function disconnectKeepalivePort() {
  if (keepaliveTimerId) {
    clearInterval(keepaliveTimerId);
    keepaliveTimerId = null;
  }
  if (keepalivePort) {
    try {
      keepalivePort.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    keepalivePort = null;
  }
}

function monitorTick() {
  if (!monitoringActive || !canUseChromeApi()) return;
  const nextLesson = getLessonKey();
  if (lessonKey !== nextLesson) {
    currentMaxIndex = -1;
    visitedQuizIndexes.clear();
    lessonKey = nextLesson;
  }
  const container = currentSlide();
  const currentView = container ? readQuestion(container) : null;
  if ((currentMaxIndex < 0 || !hasActiveQuestion(currentView)) && updatePptView()) return;
  if (currentView) advanceQuestion(currentView);
}

function startMonitoring() {
  if (monitoringActive || !canUseChromeApi()) return;
  monitoringActive = true;
  currentMaxIndex = -1;
  visitedQuizIndexes.clear();
  log('Monitoring started. Provider=' + config.model + ', threshold=' + config.submitThreshold + 's');
  void safeStorageSet({ monitoringActive: true });
  ensurePageContextObserver();
  connectKeepalivePort();
  keepaliveTimerId = setInterval(() => {
    if (!monitoringActive || !canUseChromeApi()) return;
    connectKeepalivePort();
    try {
      keepalivePort?.postMessage({ type: 'keepalive' });
    } catch {
      keepalivePort = null;
    }
  }, 20000);
  monitorIntervalId = setInterval(monitorTick, config.pollInterval);
  monitorTick();
}

function stopMonitoring() {
  if (!monitoringActive) return;
  monitoringActive = false;
  questions.clear();
  visitedQuizIndexes.clear();
  clearTimeout(nextCheck);
  nextCheck = null;
  clearInterval(monitorIntervalId);
  monitorIntervalId = null;
  disconnectKeepalivePort();
  pageMutationObserver?.disconnect();
  pageMutationObserver = null;
  log('Monitoring stopped.');
  void safeStorageSet({ monitoringActive: false });
}

async function loadConfig() {
  const data = await safeStorageGet(null);
  setSoundEnabled(data.soundEnabled);
  if (data.apiKey) config.apiKey = data.apiKey;
  if (data.baseUrl) config.baseUrl = data.baseUrl;
  if (data.model) config.model = data.model;
  if (data.submitThreshold) config.submitThreshold = parseInt(data.submitThreshold, 10);
  if (data.alertCooldown) config.alertCooldown = parseInt(data.alertCooldown, 10);
  if (data.pollInterval) config.pollInterval = parseInt(data.pollInterval, 10);
}

if (canUseChromeApi()) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'backgroundMonitorTick') return false;

    if (monitoringActive) {
      void monitorTick();
    }

    sendResponse({ ok: true });
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (!extensionContextValid || area !== 'local') return;

    for (const [key, change] of Object.entries(changes)) {
      const newValue = change?.newValue;

      if (key === 'soundEnabled') {
        setSoundEnabled(newValue);
      } else if (key in config && newValue !== undefined) {
        config[key] = ['submitThreshold', 'alertCooldown', 'pollInterval'].includes(key)
          ? parseInt(newValue, 10)
          : newValue;
      }

      if (key === 'monitoringActive') {
        if (newValue && !monitoringActive) {
          startMonitoring();
        } else if (!newValue && monitoringActive) {
          stopMonitoring();
        }
      }
    }

    if (changes.pollInterval && monitoringActive) {
      clearInterval(monitorIntervalId);
      monitorIntervalId = setInterval(monitorTick, config.pollInterval);
    }
  });
}

window.addEventListener('popstate', scheduleCheck);
window.addEventListener('hashchange', scheduleCheck);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleCheck();
});

(async () => {
  await loadConfig();
  log('Content script loaded.');

  const data = await safeStorageGet('monitoringActive');
  if (data.monitoringActive) {
    startMonitoring();
  }
})();
