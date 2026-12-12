import type { VegaWebUiSlotContext as VegaUiSlotContext } from "@haneoka/vega/web/ui";
import { createHaneokaSdfBinding } from "./typography.js";
import { applyPhoneTextProfile } from "./phoneText.js";
import { resolveHaneokaChatImage } from "./chatImages.js";
import { bindPhoneScroll } from "./phoneScroll.js";
import { VEGA_SHELL_CONTROLLER } from "@haneoka/vega/shell";
import { HANEOKA_UI_TEXT, haneokaUiLocale } from "./locale.js";
import {
  ADV_CHAT_WINDOW_TRANSITION,
  advChatWindowTransitionSeconds,
  chatDefaultDataRoot,
  chatWindowSpriteRectForDataRoot,
  createAdvTextRenderValue,
  evaluateAdvChatOutCubic,
  evaluateAdvChatOutExpo,
  type VegaDisposable,
  type StoryResourcePreparationContext,
} from "@haneoka/vega/plugin";
import { VEGA_RICH_TEXT_SERVICE, bindWebTextSelection } from "@haneoka/vega-plugin-richtext";
import { usesWebText } from "./webText.js";
import { storyRuntime } from "@haneoka/vega/runtime";
import {
  HANEOKA_THEME_HOST,
  HANEOKA_THEME_ASSETS,
  resolveHaneokaSourceAsset,
  type HaneokaThemeAssetProvider,
  type HaneokaThemeAssets,
} from "./host.js";
import { HANEOKA_CHAT_DATA_ROOT, HANEOKA_CHAT_ICONS, haneokaChatSkin } from "./chatAssets.js";
import {
  haneokaChatSourceImageBorders,
  haneokaChatSourceMaskBorders,
  haneokaChatSourceMaskSlices,
} from "@haneoka/vega-plugin-haneoka/chat-profile";
import { createHaneokaRichTextPresenter, type HaneokaRichTextPresenter } from "./rich-text.js";

type AdvPlayerState = VegaUiSlotContext["state"];
type AdvChoiceItem = AdvPlayerState["choices"]["items"][number];
type AdvChatMessage = AdvPlayerState["chat"]["messages"][number];

interface TransientSurface {
  signature: string;
  deadline: number;
  sourceVisible: boolean;
}

interface NumericTransition {
  duration: number;
  from: number;
  startedAt: number;
  to: number;
}

interface PhoneLifecycle {
  seekRevision: number;
  sourceVisible: boolean;
  window: NumericTransition | undefined;
  mode:
    | {
        duration: number;
        fromScaleX: number;
        fromScaleY: number;
        fromX: number;
        fromY: number;
        startedAt: number;
      }
    | undefined;
  screenMode: string;
}

const LOCATION_DURATION_MILLISECONDS = 2_500;
const TITLE_DURATION_MILLISECONDS = 6_000;

const chatLineDataRoot = (root: string): string => {
  const normalized = root.replace(/\/+$/u, "");
  if (!normalized || /\/ChatLINE$/iu.test(normalized)) return normalized;
  return `${normalized}/ChatLINE`;
};

const chatCommonSpritesRoot = (root: string): string => {
  const normalized = root.replace(/\/+$/u, "");
  const branch = /\/(?:Data|Prefabs)\//iu.exec(normalized);
  return branch ? `${normalized.slice(0, branch.index)}/Common/Sprites` : "";
};

export const mountHaneokaPhone = (host: HTMLElement, context: VegaUiSlotContext): { dispose(): void } => {
  const document = host.ownerDocument,
    themeHost = context.services(HANEOKA_THEME_HOST),
    assetProvider = context.services(HANEOKA_THEME_ASSETS) ?? themeHost;
  const richText = createHaneokaRichTextPresenter(
    context.services(VEGA_RICH_TEXT_SERVICE),
    createHaneokaSdfBinding(document, context.resources, context.signal),
  );
  const phone = createPhone(document);
  host.append(phone.root);
  const lifecycle: PhoneLifecycle = {
    seekRevision: context.player.seekRevision,
    sourceVisible: false,
    window: undefined,
    mode: undefined,
    screenMode: phoneMode(context.state.chat.screenMode),
  };
  let lastChat = "",
    lastMessages = "",
    lastAssets = "",
    scrollWindow = "";
  let disposed = false;
  const releaseAssets = captureStoryAssetProperties(context.root);
  const events = new AbortController();
  const chatScroll = bindPhoneScroll(phone.messages, phone.messageContent, events.signal);
  const lockScroll = bindPhoneScroll(phone.lockMessages, phone.lockContent, events.signal);
  // TypingIndicatorBottom is a preferred-height layout, including 10 units
  // above and below the 63-unit minimum text box. Reserve that same height
  // inside the timeline so its last message stays above the input.
  const updateTypingHeight = () => {
    const view = document.defaultView;
    const scale = (parseFloat(view?.getComputedStyle(phone.frame).height ?? "") || phone.frame.clientHeight) / 700;
    if (scale <= 0) return;
    const box = phone.typing.parentElement;
    if (!box) return;
    const height = parseFloat(view?.getComputedStyle(box).height ?? "") || box.offsetHeight;
    phone.root.style.setProperty("--haneoka-chat-typing-height", `${Math.max(63 * scale, height) + 20 * scale}px`);
  };
  const typingObserver = document.defaultView?.ResizeObserver
    ? new document.defaultView.ResizeObserver(updateTypingHeight)
    : undefined;
  typingObserver?.observe(phone.typing.parentElement!);
  typingObserver?.observe(phone.frame);
  const textSelection = bindWebTextSelection(phone.root, {
    textSelector: "[data-haneoka-text-content], [data-text-profile]",
    enabled: () => usesWebText(phone.root),
    revision: () => `${context.state.commandIndex}:${context.player.seekRevision}`,
    signal: context.signal,
  });
  const advance = (event: Event) => {
    event.stopPropagation();
    textSelection.requestAdvance(event, () => {
      const state = context.state;
      if (state.chat.visible && !state.seeking && !state.loading && !state.error && !state.choices.visible)
        context.actions.dispatch({ type: "advance" });
    });
  };
  phone.frame.addEventListener("click", advance, { signal: events.signal });
  // The phone overlay owns only its otherwise empty stage area. Frame taps
  // already stop propagation; scroll gestures and higher-layer controls keep
  // their existing owners, so a click advances at most once.
  phone.root.addEventListener(
    "click",
    (event) => {
      if (event.target === phone.root) advance(event);
    },
    { signal: events.signal },
  );
  phone.frame.addEventListener(
    "keydown",
    (event) => {
      if (event.target === phone.frame && !event.repeat && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        advance(event);
      }
    },
    { signal: events.signal },
  );
  const render = (immediate = false) => {
    if (disposed) return;
    const state = context.state;
    if (!state.chat.visible && !lifecycle.sourceVisible && !lifecycle.window) return;
    phone.root.style.pointerEvents = state.choices.visible ? "none" : "";
    if (state.seeking) return;
    const assets = assetProvider?.assets?.(),
      assetKey = storyAssetKey(state, context, assets),
      readPresentation = chatReadPresentation(state, context),
      messages = `${state.chat.visible ? chatMessagesKey(state.chat.messages) : ""}\u0002${assetKey}\u0003${readPresentation.signature}`,
      signature = `${chatKey(state)}\u0002${messages}`;
    if (state.chat.visible && (immediate || signature !== lastChat)) {
      chatScroll.beforeUpdate();
      lockScroll.beforeUpdate();
      lastChat = signature;
      renderPhone(
        document,
        phone,
        state,
        context,
        assetProvider,
        richText,
        readPresentation,
        immediate || messages !== lastMessages,
        immediate,
        assetKey,
      );
      updateTypingHeight();
      lastMessages = messages;
      const window = `${state.chat.windowAssetName}\u0000${state.chat.dataRoot}`;
      const reset =
        !lifecycle.sourceVisible ||
        lifecycle.seekRevision !== context.player.seekRevision ||
        phoneMode(state.chat.screenMode) !== lifecycle.screenMode ||
        window !== scrollWindow;
      scrollWindow = window;
      chatScroll.afterUpdate(reset);
      lockScroll.afterUpdate(reset);
    }
    updatePhoneLifecycle(phone, context, lifecycle, clock(document));
    phone.root.dataset.group = String(Boolean(state.chat.group));
    if (lastAssets !== assetKey) {
      lastAssets = assetKey;
      applyStoryAssets(context.root, phone.root, state, context, assetProvider, assets);
    }
  };
  const shell = context.services(VEGA_SHELL_CONTROLLER);
  let labelLocale = "";
  const subscription = shell?.subscribe((snapshot) => {
    const locale = haneokaUiLocale(snapshot.settings.uiLanguage, document);
    const key = locale + "/" + document.documentElement.lang;
    if (labelLocale === key) return;
    labelLocale = key;
    const labels = HANEOKA_UI_TEXT[locale];
    phone.root.setAttribute("aria-label", labels.phone);
    phone.frame.setAttribute("aria-label", labels.advancePhone);
    phone.messages.setAttribute("aria-label", labels.phone);
    phone.lockMessages.setAttribute("aria-label", labels.phone);
    const notifications = phone.root.querySelector<HTMLElement>(".haneoka-phone__lock-label"),
      incoming = phone.root.querySelector<HTMLElement>(".haneoka-phone__incoming-label");
    if (notifications) {
      setLanguage(notifications, document.documentElement.lang);
      richText.render(notifications, labels.notifications, true);
    }
    if (incoming) {
      setLanguage(incoming, document.documentElement.lang);
      richText.render(incoming, labels.incoming, true);
    }
  });
  const stop = animate(host, context.signal, render),
    unsubscribe = context.player.subscribePresentationObserver?.(() => render(true));
  render();
  return {
    dispose() {
      disposed = true;
      stop();
      unsubscribe?.();
      if (typeof subscription === "function") void subscription();
      else if (subscription && "dispose" in subscription) void subscription.dispose();
      events.abort();
      textSelection.dispose();
      chatScroll.dispose();
      lockScroll.dispose();
      typingObserver?.disconnect();
      richText.dispose();
      releaseAssets();
      phone.root.remove();
    },
  };
};
interface PhoneElements {
  readonly root: HTMLElement;
  readonly frame: HTMLElement;
  readonly title: HTMLElement;
  readonly batteryText: HTMLElement;
  readonly batteryFill: HTMLElement;
  readonly messages: HTMLElement;
  readonly messageContent: HTMLElement;
  readonly lockMessages: HTMLElement;
  readonly lockContent: HTMLElement;
  readonly typing: HTMLElement;
  readonly incomingName: HTMLElement;
}

const createPhone = (document: Document): PhoneElements => {
  const root = node(document, "section", "haneoka-phone");
  root.dataset.vegaFrameDialogue = "";
  root.dataset.vegaFrameCard = "";
  root.hidden = true;
  root.setAttribute("aria-label", "Story phone");

  const frame = node(document, "div", "haneoka-phone__frame");
  frame.tabIndex = 0;
  frame.setAttribute("role", "button");
  frame.setAttribute("aria-label", "Advance phone story");
  const screen = node(document, "div", "haneoka-phone__screen");
  const status = node(document, "div", "haneoka-phone__status");
  const statusIcons = node(document, "div", "haneoka-phone__status-icons");
  for (const name of ["signal", "rss", "alarm", "navi"]) {
    const icon = node(document, "span", "haneoka-phone__status-icon");
    icon.dataset.icon = name;
    statusIcons.append(icon);
  }
  const battery = node(document, "span", "haneoka-phone__battery");
  const batteryText = node(document, "span", "haneoka-phone__battery-text");
  applyPhoneTextProfile(batteryText, "battery");
  const batteryGauge = node(document, "span", "haneoka-phone__battery-gauge");
  const batteryFrame = node(document, "span", "haneoka-phone__battery-frame");
  const batteryFill = node(document, "span", "haneoka-phone__battery-fill");
  batteryGauge.append(batteryFill, batteryFrame);
  battery.append(batteryText, batteryGauge);
  status.append(statusIcons, battery);

  const chat = node(document, "section", "haneoka-phone__chat");
  const chatHeader = node(document, "header", "haneoka-phone__top");
  const back = node(document, "span", "haneoka-phone__header-icon");
  back.dataset.icon = "back";
  const title = node(document, "h2", "haneoka-phone__title");
  applyPhoneTextProfile(title, "title");
  const actions = node(document, "div", "haneoka-phone__header-actions");
  const call = node(document, "span", "haneoka-phone__header-icon");
  call.dataset.icon = "call";
  const rows = node(document, "span", "haneoka-phone__header-icon");
  rows.dataset.icon = "bars";
  actions.append(call, rows);
  chatHeader.append(status, back, title, actions);
  const messages = node(document, "div", "haneoka-phone__messages");
  messages.tabIndex = 0;
  messages.setAttribute("role", "log");
  const messageContent = node(document, "div", "haneoka-phone__messages-content");
  messages.append(messageContent);
  const composer = node(document, "footer", "haneoka-phone__composer");
  for (const name of ["plus", "photo", "picture"]) {
    const action = node(document, "span", "haneoka-phone__composer-action");
    action.dataset.icon = name;
    composer.append(action);
  }
  const typingShell = node(document, "div", "haneoka-phone__typing-shell");
  const typing = node(document, "span", "haneoka-phone__typing haneoka-rich-text");
  applyPhoneTextProfile(typing, "typing");
  const smile = node(document, "span", "haneoka-phone__composer-action");
  smile.dataset.icon = "smile";
  typingShell.append(typing, smile);
  const microphone = node(document, "span", "haneoka-phone__composer-action");
  microphone.dataset.icon = "microphone";
  composer.append(typingShell, microphone);
  chat.append(chatHeader, messages, composer);

  const lock = node(document, "section", "haneoka-phone__lock");
  const lockLabel = node(document, "div", "haneoka-phone__lock-label");
  applyPhoneTextProfile(lockLabel, "lockStatus");
  lockLabel.textContent = "通知センター";
  const lockMessages = node(document, "div", "haneoka-phone__lock-messages");
  lockMessages.tabIndex = 0;
  lockMessages.setAttribute("role", "log");
  const lockContent = node(document, "div", "haneoka-phone__messages-content");
  lockMessages.append(lockContent);
  lock.append(lockLabel, lockMessages);

  const incoming = node(document, "section", "haneoka-phone__incoming");
  const incomingName = node(document, "h2", "haneoka-phone__incoming-name");
  const incomingLabel = node(document, "p", "haneoka-phone__incoming-label");
  applyPhoneTextProfile(incomingName, "incomingName");
  applyPhoneTextProfile(incomingLabel, "incomingStatus");
  incomingLabel.textContent = "着信中...";
  incoming.append(incomingName, incomingLabel);

  screen.append(chat, lock, incoming);
  frame.append(screen);
  root.append(frame);
  return {
    root,
    frame,
    title,
    batteryText,
    batteryFill,
    messages,
    messageContent,
    lockMessages,
    lockContent,
    typing,
    incomingName,
  };
};

const updatePhoneLifecycle = (
  phone: PhoneElements,
  context: VegaUiSlotContext,
  lifecycle: PhoneLifecycle,
  now: number,
): void => {
  const sourceVisible = Boolean(context.state.chat.visible);
  const nextMode = phoneMode(context.state.chat.screenMode);
  const restored = lifecycle.seekRevision !== context.player.seekRevision;
  lifecycle.seekRevision = context.player.seekRevision;
  if (restored) {
    lifecycle.window = undefined;
    lifecycle.mode = undefined;
    phone.root.style.removeProperty("transform");
    phone.frame.style.removeProperty("transform");
    phone.frame.style.removeProperty("transform-origin");
    phone.frame.style.removeProperty("will-change");
    phone.root.dataset.phase = "idle";
  }
  const shortcut =
    restored ||
    Boolean(context.state.seeking) ||
    Boolean(context.player.Model.shouldShortCut) ||
    context.root.dataset.vegaReducedMotion === "true" ||
    Boolean(phone.root.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const playbackRate = context.player.Model.getCurrentSpeedRate();
  if (sourceVisible !== lifecycle.sourceVisible) {
    const travel = Math.max(0, context.root.clientHeight, phone.root.parentElement?.clientHeight ?? 0);
    lifecycle.mode = undefined;
    phone.frame.style.removeProperty("transform");
    phone.frame.style.removeProperty("transform-origin");
    phone.frame.style.removeProperty("will-change");
    const current = transitionValue(lifecycle.window, now, sourceVisible ? travel : 0);
    const duration = advChatWindowTransitionSeconds(sourceVisible ? "show" : "hide", playbackRate, shortcut) * 1_000;
    lifecycle.sourceVisible = sourceVisible;
    lifecycle.window = {
      duration,
      from: current,
      startedAt: now,
      to: sourceVisible ? 0 : travel,
    };
    phone.root.hidden = false;
    phone.root.dataset.phase = sourceVisible ? "enter" : "leave";
  }

  if (nextMode !== lifecycle.screenMode) {
    const before = phone.frame.getBoundingClientRect();
    lifecycle.mode = undefined;
    phone.frame.style.removeProperty("transform");
    lifecycle.screenMode = nextMode;
    phone.root.dataset.mode = nextMode;
    const after = phone.frame.getBoundingClientRect();
    if (sourceVisible && !shortcut && before.width > 0 && before.height > 0 && after.width > 0 && after.height > 0) {
      lifecycle.mode = {
        duration: (ADV_CHAT_WINDOW_TRANSITION.screenModeDuration / Math.max(0.0001, playbackRate)) * 1_000,
        fromScaleX: before.width / after.width,
        fromScaleY: before.height / after.height,
        fromX: before.left + before.width / 2 - (after.left + after.width / 2),
        fromY: before.top + before.height / 2 - (after.top + after.height / 2),
        startedAt: now,
      };
    }
  } else {
    phone.root.dataset.mode = nextMode;
  }

  const windowTransition = lifecycle.window;
  if (windowTransition) {
    const progress = transitionProgress(windowTransition, now);
    const value =
      windowTransition.from + (windowTransition.to - windowTransition.from) * evaluateAdvChatOutExpo(progress);
    phone.root.style.transform = `translateY(${value}px)`;
    if (progress >= 1) {
      lifecycle.window = undefined;
      phone.root.style.removeProperty("transform");
      if (sourceVisible) phone.root.dataset.phase = "idle";
      else {
        phone.root.hidden = true;
        phone.root.dataset.phase = "idle";
      }
    }
  } else {
    phone.root.hidden = !sourceVisible;
  }

  const modeTransition = lifecycle.mode;
  if (modeTransition) {
    const progress =
      modeTransition.duration <= 0
        ? 1
        : Math.max(0, Math.min(1, (now - modeTransition.startedAt) / modeTransition.duration));
    const remaining = 1 - evaluateAdvChatOutCubic(progress);
    phone.frame.style.transform = `translate(${
      modeTransition.fromX * remaining
    }px, ${modeTransition.fromY * remaining}px) scale(${
      1 + (modeTransition.fromScaleX - 1) * remaining
    }, ${1 + (modeTransition.fromScaleY - 1) * remaining})`;
    phone.frame.style.transformOrigin = "50% 50%";
    phone.frame.style.willChange = "transform";
    if (progress >= 1) {
      lifecycle.mode = undefined;
      phone.frame.style.removeProperty("transform");
      phone.frame.style.removeProperty("transform-origin");
      phone.frame.style.removeProperty("will-change");
    }
  }
};

const transitionProgress = (transition: NumericTransition, now: number): number =>
  transition.duration <= 0 ? 1 : Math.max(0, Math.min(1, (now - transition.startedAt) / transition.duration));

const transitionValue = (transition: NumericTransition | undefined, now: number, fallback: number): number => {
  if (!transition) return fallback;
  const progress = evaluateAdvChatOutExpo(transitionProgress(transition, now));
  return transition.from + (transition.to - transition.from) * progress;
};

const renderPhone = (
  document: Document,
  phone: PhoneElements,
  state: AdvPlayerState,
  context: VegaUiSlotContext,
  themeHost: HaneokaThemeAssetProvider | undefined,
  richText: HaneokaRichTextPresenter,
  readPresentation: ReturnType<typeof chatReadPresentation>,
  messagesChanged: boolean,
  immediate = false,
  assetKey = "",
): void => {
  setLanguage(phone.title, state.chat.titleLang);
  richText.render(phone.title, state.chat.title || "CHAT", immediate);
  setLanguage(phone.batteryText, "");
  richText.render(phone.batteryText, state.chat.batteryText || "100%", immediate);
  const battery = Number(state.chat.battery);
  phone.batteryFill.style.setProperty(
    "--haneoka-chat-battery-level",
    `${(Number.isFinite(battery) ? Math.max(0, Math.min(1, battery / 100)) : 1) * 100}%`,
  );
  setLanguage(phone.typing, state.chat.typingLang);
  richText.render(phone.typing, state.chat.typing, immediate);
  setLanguage(phone.incomingName, state.chat.titleLang);
  applyPhoneTextProfile(
    phone.incomingName,
    "incomingName",
    chatSourceProfile(state, context)?.roles.incomingName?.text,
  );
  richText.render(phone.incomingName, state.chat.title || "CHAT", immediate);
  if (!messagesChanged) return;
  const mode = phoneMode(state.chat.screenMode);
  if (mode === "incoming") return;
  const messagesHost = mode === "lock" ? phone.lockContent : phone.messageContent;
  renderPhoneMessages(
    document,
    messagesHost,
    state.chat.messages,
    state,
    context,
    themeHost,
    richText,
    readPresentation,
    immediate,
    assetKey,
  );
};

const messageRows = new WeakMap<HTMLElement, Map<string, { element: HTMLElement; signature: string }>>();

const renderPhoneMessages = (
  document: Document,
  host: HTMLElement,
  messages: readonly AdvChatMessage[],
  state: AdvPlayerState,
  context: VegaUiSlotContext,
  themeHost: HaneokaThemeAssetProvider | undefined,
  richText: HaneokaRichTextPresenter,
  readPresentation: ReturnType<typeof chatReadPresentation>,
  immediate = false,
  assetKey = "",
): void => {
  const previous = messageRows.get(host) ?? new Map<string, { element: HTMLElement; signature: string }>();
  const next = new Map<string, { element: HTMLElement; signature: string }>();
  const occurrences = new Map<string, number>();
  const lock = !!host.closest(".haneoka-phone__lock-messages");
  const updateReadCaption = (row: HTMLElement, message: AdvChatMessage) => {
    let read = row.querySelector<HTMLElement>(".haneoka-phone__read");
    if (!message.self || !(Number(message.readCount || 0) > 0) || !readPresentation.show) {
      if (read) {
        richText.releaseWithin(read);
        read.remove();
      }
      return;
    }
    if (!read) {
      read = node(document, "span", "haneoka-phone__read");
      applyPhoneTextProfile(read, "read");
      row.prepend(read);
    }
    setLanguage(read, readPresentation.caption.lang);
    const caption = readPresentation.group
      ? [readPresentation.caption.text, String(message.readCount)].filter(Boolean).join(" ")
      : readPresentation.caption.text || String(message.readCount);
    richText.render(read, caption, immediate);
  };
  for (const message of messages) {
    const ordinal = occurrences.get(message.id) ?? 0;
    occurrences.set(message.id, ordinal + 1);
    const key = JSON.stringify([message.id, ordinal]);
    // Read state changes only the adjacent label. Preserve the message's
    // existing text DOM, including a browser translation of unchanged text.
    const { readCount: _readCount, ...contentMessage } = message;
    const signature = `${assetKey}\u0002${readPresentation.showIdentity}\u0002${chatMessagesKey([contentMessage])}`;
    const existing = previous.get(key);
    if (existing?.signature === signature) {
      const existingName = existing.element.querySelector<HTMLElement>(".haneoka-phone__message-name");
      const existingText = existing.element.querySelector<HTMLElement>(".haneoka-phone__message-text");
      if (existingName) setLanguage(existingName, message.speakerLang);
      if (existingText) setLanguage(existingText, message.textLang);
      const row = existing.element.querySelector<HTMLElement>(".haneoka-phone__message-row");
      if (row) updateReadCaption(row, message);
      next.set(key, existing);
      continue;
    }
    const item = node(document, "article", "haneoka-phone__message");
    item.dataset.messageId = message.id;
    item.dataset.messageKey = key;
    item.dataset.self = String(Boolean(message.self));
    item.dataset.stamp = String(Boolean(message.stamp));

    if (!message.self && readPresentation.showIdentity) {
      const avatar = node(document, "span", "haneoka-phone__avatar");
      const source = resolveChatImage(themeHost, state, context, message.icon || message.iconAssetName, "icon");
      if (source) {
        const image = document.createElement("img");
        image.src = source;
        image.alt = "";
        avatar.append(image);
      }
      item.append(avatar);
    }

    const content = node(document, "div", "haneoka-phone__message-content");
    let name: HTMLElement | undefined;
    if (message.speaker && !message.self && readPresentation.showIdentity) {
      name = node(document, "b", "haneoka-phone__message-name");
      applyPhoneTextProfile(name, "speaker");
      setLanguage(name, message.speakerLang);
      richText.render(name, message.speaker, immediate);
      if (!lock || message.stamp) content.append(name);
    }
    const row = node(document, "div", "haneoka-phone__message-row");
    updateReadCaption(row, message);
    if (message.stamp) {
      const source = resolveChatImage(themeHost, state, context, message.stamp, "stamp");
      if (source) {
        const image = document.createElement("img");
        image.className = "haneoka-phone__stamp";
        image.src = source;
        image.alt = "";
        row.append(image);
      }
    } else {
      const bubble = node(document, "div", "haneoka-phone__bubble");
      const text = node(document, "div", "haneoka-phone__message-text haneoka-rich-text");
      applyPhoneTextProfile(text, "message");
      setLanguage(text, message.textLang);
      richText.render(text, message.text, immediate);
      if (lock && name) bubble.append(name);
      bubble.append(text);
      row.append(bubble);
    }
    content.append(row);
    item.append(content);
    if (existing) {
      richText.releaseWithin(existing.element);
      existing.element.replaceWith(item);
    }
    next.set(key, { element: item, signature });
  }
  let index = 0;
  for (const { element } of next.values()) {
    if (host.children[index] !== element) host.insertBefore(element, host.children[index] ?? null);
    index++;
  }
  for (const [key, row] of previous)
    if (!next.has(key)) {
      richText.releaseWithin(row.element);
      row.element.remove();
    }
  messageRows.set(host, next);
};

const resolveChatImage = (
  themeHost: HaneokaThemeAssetProvider | undefined,
  state: AdvPlayerState,
  context: VegaUiSlotContext,
  value: unknown,
  kind: "icon" | "stamp",
): string => {
  let resolved = resolveHaneokaChatImage(themeHost, context.player.runtime, value, kind, state.chat.dataRoot);
  if (!resolved) return "";
  resolved = preparedImage(context, resolved) ?? resolved;
  try {
    return storyRuntime().validateResourceUrl(resolved, `chat ${kind}`);
  } catch {
    return "";
  }
};

const animate = (host: HTMLElement, signal: AbortSignal, render: () => void): (() => void) => {
  const view = host.ownerDocument.defaultView;
  let active = true;
  let handle = 0;
  const request =
    view?.requestAnimationFrame?.bind(view) ??
    ((callback: FrameRequestCallback) => view?.setTimeout(() => callback(Date.now()), 16) ?? 0);
  const cancel = view?.cancelAnimationFrame?.bind(view) ?? ((id: number) => view?.clearTimeout(id));
  const frame: FrameRequestCallback = () => {
    if (!active || signal.aborted) return;
    render();
    handle = request(frame);
  };
  handle = request(frame);
  const stop = (): void => {
    if (!active) return;
    active = false;
    cancel(handle);
  };
  signal.addEventListener("abort", stop, { once: true });
  return () => {
    signal.removeEventListener("abort", stop);
    stop();
  };
};

const node = <K extends keyof HTMLElementTagNameMap>(
  document: Document,
  tag: K,
  className = "",
): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag);
  element.className = className;
  return element;
};

const setText = (element: HTMLElement, value: unknown): void => {
  const next = typeof value === "string" ? value : value == null ? "" : String(value);
  if (element.textContent !== next) element.textContent = next;
};

const setLanguage = (element: HTMLElement, value: unknown): void => {
  const next = typeof value === "string" ? value : "";
  if (element.lang !== next) element.lang = next;
};

const finite = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const clock = (document: Document): number => document.defaultView?.performance?.now() ?? Date.now();

const talkWindow = (value: string): "default" | "center" | "psych" => {
  const normalized = value.toLowerCase();
  if (normalized.includes("center")) return "center";
  if (normalized.includes("psych")) return "psych";
  return "default";
};

const phoneMode = (value: unknown): "chat" | "incoming" | "lock" => {
  const mode = Number(value);
  if (mode === 1) return "incoming";
  if (mode === 2) return "lock";
  return "chat";
};

const choiceKey = (items: readonly AdvChoiceItem[], visible: boolean): string =>
  visible
    ? items
        .map(
          ({ key, text, lang, enabled }) =>
            `${key}\u0000${text}\u0000${lang ?? ""}\u0000${enabled === false ? "0" : "1"}`,
        )
        .join("\u0001")
    : "";

const chatKey = (state: AdvPlayerState): string =>
  state.chat.visible
    ? [
        state.chat.title,
        state.chat.titleLang,
        state.chat.typing,
        state.chat.typingLang,
        state.chat.batteryText,
        state.chat.battery,
        state.chat.screenMode,
        state.chat.group,
      ].join("\u0001")
    : "";

const chatSourceProfile = (state: AdvPlayerState, context: VegaUiSlotContext) =>
  haneokaChatSkin(
    state.chat.windowAssetName,
    state.chat.dataRoot || chatDefaultDataRoot(context.player.runtime) || HANEOKA_CHAT_DATA_ROOT,
  )?.sourceProfile;

function chatReadPresentation(state: AdvPlayerState, context: VegaUiSlotContext) {
  const assets = context.player.runtime.chatAssets as
    (NonNullable<typeof context.player.runtime.chatAssets> & { readonly readText?: unknown }) | undefined;
  const caption =
    assets?.readText === undefined
      ? { text: "既読", lang: "ja" }
      : context.player.resolveLocalizedText(assets.readText);
  const master = assets?.masters?.[String(state.chat.chatId)] as { readonly layoutMode?: unknown } | undefined;
  const layoutMode = Number(master?.layoutMode ?? 0);
  const profile = chatSourceProfile(state, context);
  const group = profile?.group ?? Boolean(state.chat.group);
  const show = profile?.visibility.read ?? layoutMode !== 1;
  const showIdentity = profile?.visibility.identity ?? true;
  return {
    caption,
    group,
    show,
    showIdentity,
    signature: JSON.stringify([caption.text, caption.lang, group, show, showIdentity]),
  };
}

const chatMessagesKey = (messages: readonly AdvChatMessage[]): string =>
  messages
    .map(({ id, speaker, speakerLang, text, textLang, stamp, icon, iconAssetName, self, readCount }) =>
      [id, speaker, speakerLang, text, textLang, stamp, icon, iconAssetName, self, readCount].join("\u0000"),
    )
    .join("\u0001");

const STORY_ASSET_PROPERTIES: Readonly<
  Record<
    | "chatWindow"
    | "chatBackground"
    | "chatBackgroundFallback"
    | "chatLock"
    | "chatTextBox"
    | "chatComposerPlus"
    | "chatComposerPhoto"
    | "chatComposerPicture"
    | "chatComposerSmile"
    | "chatComposerMicrophone",
    string
  >
> = Object.freeze({
  chatWindow: "--haneoka-chat-window-image",
  chatBackground: "--haneoka-chat-background-image",
  chatBackgroundFallback: "--haneoka-chat-background-fallback-image",
  chatLock: "--haneoka-chat-lock-image",
  chatTextBox: "--haneoka-chat-text-box-image",
  chatComposerPlus: "--haneoka-chat-composer-plus-image",
  chatComposerPhoto: "--haneoka-chat-composer-photo-image",
  chatComposerPicture: "--haneoka-chat-composer-picture-image",
  chatComposerSmile: "--haneoka-chat-composer-smile-image",
  chatComposerMicrophone: "--haneoka-chat-composer-microphone-image",
});

type HaneokaStoryAssetKey = keyof typeof STORY_ASSET_PROPERTIES;

const CHAT_ICON_PROPERTIES: Readonly<Record<string, string>> = Object.freeze({
  signal: "--haneoka-chat-icon-signal-image",
  rss: "--haneoka-chat-icon-rss-image",
  alarm: "--haneoka-chat-icon-alarm-image",
  navi: "--haneoka-chat-icon-navi-image",
  back: "--haneoka-chat-icon-back-image",
  bars: "--haneoka-chat-icon-bars-image",
  call: "--haneoka-chat-icon-call-image",
  batteryFrame: "--haneoka-chat-icon-battery-frame-image",
});

const CHAT_LAYOUT_PROPERTIES = Object.freeze([
  "--haneoka-chat-root-width-height",
  "--haneoka-chat-root-aspect",
  "--haneoka-chat-background-color",
  "--haneoka-chat-top-color",
  "--haneoka-chat-title-color",
  "--haneoka-chat-chrome-color",
  "--haneoka-chat-message-color",
  "--haneoka-chat-speaker-color",
  "--haneoka-chat-my-bubble-color",
  "--haneoka-chat-other-bubble-color",
  "--haneoka-chat-read-color",
  "--haneoka-chat-mask-image",
  "--haneoka-chat-mask-border",
  "--haneoka-chat-mask-slices",
  "--haneoka-chat-mask-radius",
  "--haneoka-chat-mask-edge",
  "--haneoka-chat-mask-source-size",
  "--haneoka-chat-bubble-edge",
  "--haneoka-chat-bubble-source-size",
  "--haneoka-chat-mask-corners",
  "--haneoka-chat-text-box-corners",
  "--haneoka-chat-icon-color",
  "--haneoka-chat-battery-color",
  "--haneoka-chat-battery-text-color",
  "--haneoka-chat-typing-color",
  "--haneoka-chat-incoming-name-color",
  "--haneoka-chat-incoming-label-color",
  "--haneoka-chat-lock-color",
  "--haneoka-chat-lock-brightness",
  "--haneoka-chat-overlay-width",
  "--haneoka-chat-overlay-height",
  "--haneoka-chat-mask-top",
  "--haneoka-chat-mask-offset-x",
  "--haneoka-chat-mask-width",
  "--haneoka-chat-mask-height",
  "--haneoka-chat-incoming-root-width-height",
  "--haneoka-chat-incoming-root-width-width",
] as const);

const captureStoryAssetProperties = (root: HTMLElement): (() => void) => {
  const properties = [
    ...Object.values(STORY_ASSET_PROPERTIES),
    ...Object.values(CHAT_ICON_PROPERTIES),
    ...CHAT_LAYOUT_PROPERTIES,
  ];
  const previous = new Map(properties.map((property) => [property, root.style.getPropertyValue(property)] as const));
  return () => {
    for (const [property, value] of previous) {
      if (value) root.style.setProperty(property, value);
      else root.style.removeProperty(property);
    }
  };
};

const applyStoryAssets = (
  root: HTMLElement,
  phone: HTMLElement,
  state: AdvPlayerState,
  context: VegaUiSlotContext,
  themeHost: HaneokaThemeAssetProvider | undefined,
  assets: HaneokaThemeAssets | undefined,
): void => {
  const runtime = context.player.runtime;
  const dataRoot =
    String(state.chat.dataRoot || "").replace(/\/+$/u, "") || chatDefaultDataRoot(runtime) || HANEOKA_CHAT_DATA_ROOT;
  const defaultRoot = chatDefaultDataRoot(runtime) || HANEOKA_CHAT_DATA_ROOT;
  const skin = haneokaChatSkin(state.chat.windowAssetName, dataRoot);
  const lineRoot = chatLineDataRoot(defaultRoot);
  const commonSpritesRoot = chatCommonSpritesRoot(defaultRoot);
  const mode = phoneMode(state.chat.screenMode);
  const usesChat = mode === "chat";
  const usesMessages = usesChat || mode === "lock";
  const resolveSource = (path: string): string => resolveHaneokaSourceAsset(themeHost, path);
  const sourcePath = (directory: string, file: string): string => (directory ? `${directory}/${file}` : "");
  const derived: Readonly<Record<HaneokaStoryAssetKey, string | undefined>> = {
    chatWindow: resolveSource(skin?.window ?? sourcePath(dataRoot, "chatwindow_image.png")),
    chatBackground: usesChat
      ? resolveSource(skin ? (skin.background ?? "") : sourcePath(dataRoot, "back.png"))
      : undefined,
    chatBackgroundFallback:
      usesChat && !skin?.sourceProfile ? resolveSource(sourcePath(defaultRoot, "back.png")) : undefined,
    chatLock: mode === "lock" ? resolveSource(skin ? (skin.lock ?? "") : sourcePath(dataRoot, "lock.png")) : undefined,
    chatTextBox: usesMessages ? resolveSource(sourcePath(commonSpritesRoot, "default_text_box.png")) : undefined,
    chatComposerPlus: usesChat ? resolveSource(sourcePath(lineRoot, "ADVChatIconLine_Plus.png")) : undefined,
    chatComposerPhoto: usesChat ? resolveSource(sourcePath(lineRoot, "ADVChatIconLine_Photo.png")) : undefined,
    chatComposerPicture: usesChat ? resolveSource(sourcePath(lineRoot, "ADVChatIconLine_Pic.png")) : undefined,
    chatComposerSmile: usesChat ? resolveSource(sourcePath(lineRoot, "ADVChatIconLine_Smile.png")) : undefined,
    chatComposerMicrophone: usesChat ? resolveSource(sourcePath(lineRoot, "ADVChatIconLine_Mic.png")) : undefined,
  };
  for (const [key, property] of Object.entries(STORY_ASSET_PROPERTIES) as Array<
    [keyof typeof STORY_ASSET_PROPERTIES, string]
  >) {
    const required =
      key === "chatWindow" ||
      (key === "chatLock" && mode === "lock") ||
      (key === "chatTextBox" && usesMessages) ||
      (key !== "chatLock" && key !== "chatTextBox" && usesChat);
    const image = required ? preparedImage(context, assets?.[key] ?? derived[key]) : undefined;
    if (key === "chatTextBox")
      phone.toggleAttribute(
        "data-text-box-mask-ready",
        applySourceMaskCorners(root, "--haneoka-chat-text-box-corners", context, assets?.[key] ?? derived[key]),
      );
    if (
      skin?.sourceProfile &&
      !image &&
      (key === "chatBackground" || key === "chatBackgroundFallback" || key === "chatLock")
    ) {
      root.style.setProperty(property, "none");
    } else setCssImage(root, property, image);
  }
  const chatIcons = {
    ...HANEOKA_CHAT_ICONS,
    ...storyRuntime().chatIconSprites,
    ...assets?.chatIcons,
  };
  for (const [key, property] of Object.entries(CHAT_ICON_PROPERTIES)) {
    setCssImage(
      root,
      property,
      usesChat ? preparedImage(context, chatIcons?.[key as keyof typeof chatIcons]) : undefined,
    );
  }

  const rect = {
    ...(skin?.rect ?? chatWindowSpriteRectForDataRoot(dataRoot, runtime)),
    ...runtime.chatAssets?.windowRectsByDataRoot?.[skin?.dataRoot ?? dataRoot],
  };
  const overlayWidth = positive(rect.width) ? (rect.width / 720) * 100 : (768 / 720) * 100;
  const overlayHeight = positive(rect.height) ? (rect.height / 700) * 100 : (1536 / 700) * 100;
  const maskTop = positive(rect.maskTop) ? (rect.maskTop / 700) * 100 : (30 / 700) * 100;
  const maskWidth = positive(rect.maskWidth) ? (rect.maskWidth / 720) * 100 : (700.2445068359375 / 720) * 100;
  const maskHeight = positive(rect.maskHeight) ? (rect.maskHeight / 700) * 100 : (1470.4112548828125 / 700) * 100;
  const incomingRootWidthHeight = positive(rect.height) ? (720 / rect.height) * 100 : 46.875;
  const incomingRootWidthWidth = positive(rect.width) ? (720 / rect.width) * 100 : 93.75;
  root.style.setProperty("--haneoka-chat-overlay-width", `${overlayWidth}%`);
  root.style.setProperty("--haneoka-chat-overlay-height", `${overlayHeight}%`);
  root.style.setProperty("--haneoka-chat-mask-top", `${maskTop}%`);
  root.style.setProperty("--haneoka-chat-mask-offset-x", `${(finite(rect.maskOffsetX) / 720) * 100}%`);
  root.style.setProperty("--haneoka-chat-mask-width", `${maskWidth}%`);
  root.style.setProperty("--haneoka-chat-mask-height", `${maskHeight}%`);
  root.style.setProperty("--haneoka-chat-incoming-root-width-height", `${incomingRootWidthHeight}cqh`);
  root.style.setProperty("--haneoka-chat-incoming-root-width-width", `${incomingRootWidthWidth}cqw`);
  const profile = skin?.sourceProfile;
  const colour = (value: readonly number[] | undefined): string | undefined =>
    value
      ? `rgba(${value
          .slice(0, 3)
          .map((v) => Math.round(v * 255))
          .join(",")},${value[3] ?? 1})`
      : undefined;
  const colours = {
    background: profile?.roles.background?.image?.color,
    top: profile?.roles.top?.image?.color,
    title: profile?.roles.title?.text?.color,
    chrome: profile?.roles.title?.text?.color,
    icon: profile?.roles.signal?.image?.color,
    battery: profile?.roles.batteryFill?.image?.color,
    "battery-text": profile?.roles.batteryText?.text?.color,
    typing: profile?.roles.typingText?.text?.color,
    "incoming-name": profile?.roles.incomingName?.text?.color,
    "incoming-label": profile?.roles.incomingLabel?.text?.color,
    lock: profile?.roles.lockLabel?.text?.color,
    message: profile?.roles.otherText?.text?.color,
    speaker: profile?.roles.otherName?.text?.color,
    "my-bubble": profile?.roles.myBubble?.image?.color,
    "other-bubble": profile?.roles.otherBubble?.image?.color,
    read: profile?.roles.myRead?.text?.color,
  };
  for (const [role, value] of Object.entries(colours)) {
    const property = `--haneoka-chat-${role}-color`,
      css = colour(value);
    if (css) root.style.setProperty(property, css);
    else root.style.removeProperty(property);
  }
  const lockTint = profile?.roles.lockBackground?.image?.color;
  if (lockTint) root.style.setProperty("--haneoka-chat-lock-brightness", String(lockTint[0]));
  else root.style.removeProperty("--haneoka-chat-lock-brightness");
  if (profile) {
    root.style.setProperty(
      "--haneoka-chat-root-width-height",
      `${(profile.rootSize[0] / profile.rootSize[1]) * 100}cqh`,
    );
    root.style.setProperty("--haneoka-chat-root-aspect", `${profile.rootSize[0]} / ${profile.rootSize[1]}`);
    const maskSource = profile.roles.mask?.image?.source;
    const resolvedMask = maskSource ? resolveSource(maskSource) : undefined;
    setCssImage(root, "--haneoka-chat-mask-image", resolvedMask ? preparedImage(context, resolvedMask) : undefined);
    phone.toggleAttribute(
      "data-screen-mask-ready",
      applySourceMaskCorners(root, "--haneoka-chat-mask-corners", context, resolvedMask),
    );
    const border = haneokaChatSourceMaskBorders(profile);
    if (border)
      root.style.setProperty(
        "--haneoka-chat-mask-border",
        border.map((v) => `${(v / profile.rootSize[1]) * 100}cqh`).join(" "),
      );
    const slices = haneokaChatSourceMaskSlices(profile);
    if (slices) root.style.setProperty("--haneoka-chat-mask-slices", slices.join(" "));
    // Source's opaque center band lets the 63-pixel slice extend to 69 pixels.
    // This overlap covers compositor edge sampling at small phone sizes.
    for (const [part, role] of [
      ["mask", "mask"],
      ["bubble", "otherBubble"],
    ] as const) {
      const borders = haneokaChatSourceImageBorders(profile, role),
        sprite = profile.roles[role]?.image?.sprite;
      if (borders && sprite) {
        const edge = borders[3]!;
        root.style.setProperty(`--haneoka-chat-${part}-edge`, `${(edge / profile.rootSize[1]) * 100}cqh`);
        root.style.setProperty(
          `--haneoka-chat-${part}-source-size`,
          `${((edge * sprite.rect.width * CHAT_MASK_CORNER_SIZE) / CHAT_MASK_SOURCE_SIZE / sprite.border.x / profile.rootSize[1]) * 100}cqh`,
        );
      }
    }
    root.style.setProperty("--haneoka-chat-mask-radius", "0px");
  } else {
    phone.removeAttribute("data-screen-mask-ready");
    for (const property of [
      "--haneoka-chat-root-width-height",
      "--haneoka-chat-root-aspect",
      "--haneoka-chat-mask-image",
      "--haneoka-chat-mask-border",
      "--haneoka-chat-mask-slices",
      "--haneoka-chat-mask-radius",
      "--haneoka-chat-mask-edge",
      "--haneoka-chat-mask-source-size",
      "--haneoka-chat-bubble-edge",
      "--haneoka-chat-bubble-source-size",
      "--haneoka-chat-mask-corners",
    ])
      root.style.removeProperty(property);
  }
};

const storyAssetKey = (
  state: AdvPlayerState,
  context: VegaUiSlotContext,
  assets: HaneokaThemeAssets | undefined,
): string => {
  const fallbackIcons = storyRuntime().chatIconSprites;
  const icons = {
    ...HANEOKA_CHAT_ICONS,
    ...fallbackIcons,
    ...assets?.chatIcons,
  };
  return [
    state.chat.screenMode,
    state.chat.dataRoot,
    state.chat.windowAssetName,
    chatDefaultDataRoot(context.player.runtime),
    ...Object.keys(STORY_ASSET_PROPERTIES).map((key) => assets?.[key as HaneokaStoryAssetKey] ?? ""),
    ...Object.keys(CHAT_ICON_PROPERTIES).map((key) => icons?.[key as keyof typeof icons] ?? ""),
  ].join("\u0000");
};

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

const sourceMaskCorners = new WeakMap<object, Map<string, readonly string[]>>();
const CHAT_MASK_SOURCE_SIZE = 128;
const CHAT_MASK_CORNER_SIZE = 69;

export async function prepareHaneokaPhoneMasks(
  context: StoryResourcePreparationContext,
  sources: readonly string[],
): Promise<void> {
  const document = context.document;
  if (!document) return;
  const cache = sourceMaskCorners.get(context.resources) ?? new Map<string, readonly string[]>();
  sourceMaskCorners.set(context.resources, cache);
  await Promise.all(
    [...new Set(sources)].map(async (source) => {
      if (cache.has(source)) return;
      const bytes = await context.resources.load(source, context.signal);
      const png = `data:image/png;base64,${btoa(Array.from(bytes, (value) => String.fromCharCode(value)).join(""))}`;
      const corners = Array.from({ length: 4 }, (_, index) => {
        const start = CHAT_MASK_SOURCE_SIZE - CHAT_MASK_CORNER_SIZE;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${(index % 2) * start} ${Math.floor(index / 2) * start} ${CHAT_MASK_CORNER_SIZE} ${CHAT_MASK_CORNER_SIZE}"><image href="${png}" width="${CHAT_MASK_SOURCE_SIZE}" height="${CHAT_MASK_SOURCE_SIZE}"/></svg>`;
        return `data:image/svg+xml,${encodeURIComponent(svg)}`;
      });
      await Promise.all(
        corners.map(async (source) => {
          const image = document.createElement("img");
          image.src = source;
          await image.decode();
        }),
      );
      cache.set(source, corners);
    }),
  );
}

const applySourceMaskCorners = (
  root: HTMLElement,
  property: string,
  context: VegaUiSlotContext,
  source: string | undefined,
): boolean => {
  const corners = source && context.resources ? sourceMaskCorners.get(context.resources)?.get(source) : undefined;
  if (corners) {
    root.style.setProperty(property, corners.map((value) => `url("${value}")`).join(","));
    return true;
  }
  root.style.removeProperty(property);
  return false;
};

const preparedImage = (context: VegaUiSlotContext, source: string | undefined): string | undefined => {
  if (!source) return source;
  const resources = context.resources as
    | (NonNullable<VegaUiSlotContext["resources"]> & {
        resolvePreparedRenderable?(source: string): string | undefined;
      })
    | undefined;
  return resources?.resolvePreparedRenderable?.(source) ?? source;
};

const setCssImage = (root: HTMLElement, property: string, value: string | undefined): void => {
  if (!value) {
    root.style.removeProperty(property);
    return;
  }
  root.style.setProperty(
    property,
    `url("${value.replace(/["\\\n\r]/gu, (character) => encodeURIComponent(character))}")`,
  );
};
