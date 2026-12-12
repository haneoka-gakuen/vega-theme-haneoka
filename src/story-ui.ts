import { createTalkPortrait } from "@haneoka/vega/web/ui";
import type { VegaWebUiSlotContext as VegaUiSlotContext } from "@haneoka/vega/web/ui";
import { bindHaneokaViewport } from "./viewport.js";
import { createAdvTextRenderValue, type VegaDisposable } from "@haneoka/vega/plugin";
import { VEGA_SHELL_CONTROLLER } from "@haneoka/vega/shell";
import { VEGA_RICH_TEXT_SERVICE, bindWebTextSelection } from "@haneoka/vega-plugin-richtext";
import { usesWebText } from "./webText.js";
import { createHaneokaRichTextPresenter } from "./rich-text.js";
import { createHaneokaSdfBinding, haneokaFontBank } from "./typography.js";
import { createHaneokaScene, loadHaneokaScenes, type HaneokaScene } from "./scene.js";
import { mountHaneokaPhone } from "./phone.js";
import { HANEOKA_UI_TEXT, haneokaTextLocale, haneokaUiLocale } from "./locale.js";

export const mountHaneokaStoryUi = (host: HTMLElement, context: VegaUiSlotContext): VegaDisposable => {
  const document = host.ownerDocument,
    root = document.createElement("section");
  root.className = "haneoka-story-ui";
  root.lang = haneokaTextLocale("", document);
  const fontBank = haneokaFontBank(document, context.resources);
  fontBank.uiLanguage = root.lang;
  root.setAttribute("aria-live", "polite");
  host.append(root);
  const portrait = createTalkPortrait(root, context);
  const viewport = bindHaneokaViewport(host, context);
  const richText = createHaneokaRichTextPresenter(
    context.services(VEGA_RICH_TEXT_SERVICE),
    createHaneokaSdfBinding(document, context.resources, context.signal),
  );
  const phone = mountHaneokaPhone(root, context),
    events = new AbortController();
  const centerBackdrop = document.createElement("div");
  centerBackdrop.className = "haneoka-center-talk-backdrop";
  centerBackdrop.dataset.vegaFrameDialogue = "";
  centerBackdrop.hidden = true;
  centerBackdrop.setAttribute("aria-hidden", "true");
  root.insertBefore(centerBackdrop, phoneRoot());
  const loading = document.createElement("div");
  loading.className = "haneoka-loading";
  const loadingLabel = document.createElement("span"),
    progress = document.createElement("progress");
  progress.max = 1;
  loading.append(loadingLabel, progress);
  const error = document.createElement("div");
  error.className = "haneoka-error";
  error.setAttribute("role", "alert");
  root.append(loading, error);
  const shell = context.services(VEGA_SHELL_CONTROLLER);
  let labels = HANEOKA_UI_TEXT[haneokaUiLocale("auto", document)],
    disposed = false;
  const setHidden = (element: HTMLElement, hidden: boolean) => {
    if (element.hidden !== hidden) element.hidden = hidden;
  };
  const scenes = new Map<string, HaneokaScene>();
  const captionDisposers: Array<() => void> = [];
  let choiceScenes: HaneokaScene[] = [],
    choiceKey = "",
    choiceLanguage = "",
    choiceVisible = false;
  let choiceItems = context.state.choices.items.map(({ key, text, enabled, lang }) => ({ key, text, enabled, lang }));
  const textSelection = bindWebTextSelection(root, {
    textSelector: "[data-haneoka-text-content], [data-text-profile]",
    enabled: () => usesWebText(root),
    revision: () => `${context.state.commandIndex}:${context.player.seekRevision}`,
    signal: context.signal,
  });
  const advance = (event: Event) => {
    event.stopPropagation();
    textSelection.requestAdvance(event, () => context.actions.dispatch({ type: "advance" }));
  };
  let refresh = () => {};
  const subscription = shell?.subscribe((snapshot) => {
    const language = haneokaTextLocale(snapshot.settings.uiLanguage, document);
    const nextLabels = HANEOKA_UI_TEXT[haneokaUiLocale(snapshot.settings.uiLanguage, document)];
    if (root.lang === language && labels === nextLabels) return;
    root.lang = language;
    fontBank.uiLanguage = root.lang;
    labels = nextLabels;
    for (const name of ["default", "center", "psych"])
      scenes.get(name)?.root.setAttribute("aria-label", labels.advance);
    refresh();
  });
  void loadHaneokaScenes(document)
    .then((data) => {
      if (disposed || context.signal.aborted) return;
      for (const [key, name] of Object.entries({
        default: "UIDefaultTalkWindow",
        center: "UICenterTalkWindow",
        psych: "UIPsychTalkWindow",
        title: "UIAdvTitleView",
        location: "UIAdvLocationVIew",
        subtitles: "UIAdvSubtitlesView",
        choices: "UIAdvChoiceView",
      })) {
        const scene = createHaneokaScene(document, data, name);
        setHidden(scene.root, true);
        scenes.set(key, scene);
        root.insertBefore(scene.root, phoneRoot());
        if (key === "title" || key === "location") scene.root.dataset.vegaFrameCard = "";
        if (["default", "center", "psych", "subtitles", "title", "location"].includes(key))
          scene.root.dataset.vegaFrameDialogue = "";
        if (["default", "center", "psych"].includes(key)) {
          scene.root.dataset.window = key;
          scene.root.tabIndex = 0;
          scene.root.setAttribute("role", "button");
          scene.root.setAttribute("aria-label", labels.advance);
          scene.root.style.pointerEvents = "auto";
          scene.root.addEventListener("click", advance, {
            signal: events.signal,
          });
          for (const name of ["TalkNextIndicator", "AutoIcon", "FastIcon"])
            for (const indicator of scene.all(name)) indicator.dataset.vegaFrameExclude = "";
          scene.root.addEventListener(
            "keydown",
            (event) => {
              if (
                event.target === scene.root &&
                !event.repeat &&
                !event.isComposing &&
                !event.ctrlKey &&
                !event.metaKey &&
                (event.key === "Enter" || event.key === " ")
              ) {
                event.preventDefault();
                advance(event);
              }
            },
            { signal: events.signal },
          );
        }
      }
      const title = scenes.get("title")!,
        location = scenes.get("location")!,
        subtitles = scenes.get("subtitles")!,
        choiceContainer = scenes.get("choices")!.get("Choices");
      choiceContainer.replaceChildren();
      // AdvTitle/AdvLocation Play are authored one-shots (6.0s / 2.5s). The
      // CSS animation and its hide timer share one clock so title does not
      // hold for six seconds and then hold again before its exit.
      const captionState = (scene: HaneokaScene, kind: "title" | "location") => {
        let key = "",
          until = 0,
          phase: "hidden" | "showing" | "leaving" = "hidden",
          timer = 0;
        const cycleClass = `haneoka-caption-cycle-${kind}`;
        const nativeDurationMs = kind === "title" ? 6000 : 2500;
        const hideNow = () => {
          if (timer) document.defaultView?.clearTimeout(timer);
          timer = 0;
          scene.root.classList.remove(cycleClass);
          scene.root.style.removeProperty("--haneoka-caption-duration");
          setHidden(scene.root, true);
          phase = "hidden";
          key = "";
        };
        const finish = () => {
          if (timer) document.defaultView?.clearTimeout(timer);
          timer = 0;
          if (phase !== "showing") return;
          scene.root.classList.remove(cycleClass);
          setHidden(scene.root, true);
          phase = "leaving";
        };
        captionDisposers.push(hideNow);
        return {
          hideNow,
          update(text: string, visible: boolean, now: number, restored: boolean, durationMs = 0) {
            const framePhase = context.state[kind].framePhase;
            if (framePhase !== undefined && visible && text) {
              if (timer) document.defaultView?.clearTimeout(timer);
              timer = 0;
              key = "";
              scene.root.classList.remove(cycleClass);
              setHidden(scene.root, false);
              // Match the two Unity caption curves on the export clock, including reverse seeks.
              const ease = (value: number) => {
                const t = Math.min(1, Math.max(0, value));
                return t * t * (3 - 2 * t);
              };
              const title = kind === "title";
              const out = ease(title ? framePhase * 6 - 5 : (framePhase - 0.8) / 0.2);
              const alpha = title ? 1 - out : ease(framePhase / 0.12) * (1 - ease((framePhase - 0.8) / 0.12));
              const shift = (title ? 0 : 1 - ease(framePhase / 0.2)) - out;
              if (scene.root.style.opacity !== String(alpha)) scene.root.style.opacity = String(alpha);
              const translate = String(shift * 27.777778) + "cqh 0";
              if (scene.root.style.translate !== translate) scene.root.style.translate = translate;
              return;
            }
            scene.root.style.removeProperty("opacity");
            scene.root.style.removeProperty("translate");
            if (!visible || !text) return hideNow();
            if (text !== key || restored) {
              if (timer) document.defaultView?.clearTimeout(timer);
              key = text;
              const totalMs = durationMs > 0 ? durationMs : nativeDurationMs;
              const offsetMs = (context.state[kind].offsetSeconds ?? 0) * 1000;
              until = now + totalMs - offsetMs;
              phase = "showing";
              scene.root.classList.remove(cycleClass);
              setHidden(scene.root, false);
              scene.root.style.setProperty("--haneoka-caption-duration", `${totalMs}ms`);
              void scene.root.offsetWidth;
              scene.root.classList.add(cycleClass);
              scene.root.style.animationDelay = offsetMs ? -offsetMs + "ms" : "";
              timer = document.defaultView?.setTimeout(finish, Math.max(0, totalMs - offsetMs)) ?? 0;
              return;
            }
            if (now >= until && phase === "showing") {
              finish();
            }
          },
        };
      };
      const titleCaption = captionState(title, "title"),
        locationCaption = captionState(location, "location");
      let seekRevision = -1;
      let inputKey = "";
      refresh = () => {
        if (disposed) return;
        const state = context.state;
        // Caption animation and expiry have their own CSS clock and timer.
        const now = document.defaultView?.performance.now() ?? Date.now();
        const talk = state.talk;
        // Locale refresh mutates items in place; compare the fields the buttons consume.
        const choicesChanged =
          !state.seeking &&
          (root.lang !== choiceLanguage ||
            state.choices.visible !== choiceVisible ||
            state.choices.items.length !== choiceItems.length ||
            state.choices.items.some((item, index) => {
              const previous = choiceItems[index]!;
              return (
                item.key !== previous.key ||
                item.text !== previous.text ||
                item.enabled !== previous.enabled ||
                item.lang !== previous.lang
              );
            }));
        const signature = choicesChanged
          ? JSON.stringify([root.lang, state.choices.visible, state.choices.items])
          : choiceKey;
        const key = [
          root.lang,
          state.loading,
          state.preload.done,
          state.preload.total,
          state.error,
          state.seeking,
          context.player.seekRevision,
          talk.window,
          talk.enabled,
          talk.visible,
          talk.presentation,
          talk.shakeX,
          talk.shakeY,
          talk.fontScale,
          talk.textLang,
          talk.displayedText,
          talk.text,
          talk.textFormat,
          talk.textDisplayMode,
          talk.speaker,
          talk.portraitRef,
          talk.speakerLang,
          talk.textComplete,
          state.autoPlay,
          state.fastForward,
          state.title.text,
          state.title.visible,
          state.title.duration,
          state.title.lang,
          state.location.lang,
          state.location.duration,
          state.title.offsetSeconds,
          state.location.offsetSeconds,
          state.title.framePhase,
          state.location.framePhase,
          state.location.text,
          state.location.visible,
          state.subtitles.visible,
          state.subtitles.text,
          state.subtitles.lang,
          signature,
        ].join("\u0000");
        if (key === inputKey) return;
        inputKey = key;
        setHidden(loading, !state.loading);
        if (loadingLabel.textContent !== labels.loading) loadingLabel.textContent = labels.loading;
        if (state.loading) progress.value = state.preload.total ? state.preload.done / state.preload.total : 0;
        setHidden(error, !state.error);
        if (error.textContent !== (state.error || "")) error.textContent = state.error || "";
        portrait.update();
        if (state.seeking) return;
        const restored = seekRevision !== context.player.seekRevision;
        seekRevision = context.player.seekRevision;
        const windowType = /psych/iu.test(state.talk.window)
          ? "psych"
          : /center/iu.test(state.talk.window)
            ? "center"
            : "default";
        for (const key of ["default", "center", "psych"]) {
          const scene = scenes.get(key)!;
          const hidden =
            !state.talk.enabled ||
            !state.talk.visible ||
            (state.talk.presentation ?? "default") !== "default" ||
            windowType !== key;
          setHidden(scene.root, hidden);
          if (hidden) continue;
          scene.root.style.translate = `${state.talk.shakeX}px ${state.talk.shakeY}px`;
          const text = scene.get("TalkText");
          text.style.setProperty("--vega-dialogue-font-scale", String(state.talk.fontScale ?? 1));
          if (text.lang !== (state.talk.textLang ?? "")) text.lang = state.talk.textLang ?? "";
          richText.render(
            text,
            createAdvTextRenderValue(state.talk.displayedText, {
              format: state.talk.textFormat,
              displayMode: state.talk.textDisplayMode,
              language: state.talk.textLang,
            }),
            restored,
            state.talk.text,
          );
          const speaker = scene.all("SpeakerText")[0];
          if (speaker) {
            setHidden(scene.get("Speaker"), !state.talk.speaker);
            if (speaker.lang !== (state.talk.speakerLang ?? "")) speaker.lang = state.talk.speakerLang ?? "";
            richText.render(speaker, state.talk.speaker, restored);
          }
          for (const indicator of scene.all("TalkNextIndicator"))
            setHidden(indicator, !state.talk.textComplete || state.autoPlay || state.fastForward);
          for (const indicator of scene.all("AutoIcon")) setHidden(indicator, !state.autoPlay);
          for (const indicator of scene.all("FastIcon")) setHidden(indicator, !state.fastForward);
          for (const indicator of [...scene.all("AutoIcon"), ...scene.all("FastIcon")]) {
            if (indicator.hidden) continue;
            for (const label of indicator.querySelectorAll<HTMLElement>("[data-text-profile]")) {
              const profile = JSON.parse(label.dataset.textProfile!) as { value: string };
              richText.render(label, profile.value, restored);
            }
          }
        }
        setHidden(centerBackdrop, Boolean(scenes.get("center")!.root.hidden));
        titleCaption.update(
          state.title.text,
          state.title.visible,
          now,
          restored,
          state.title.duration > 0 ? state.title.duration * 1000 : 0,
        );
        locationCaption.update(
          state.location.text,
          state.location.visible,
          now,
          restored,
          (state.location.duration ?? 2.5) * 1000,
        );
        setHidden(subtitles.root, !state.subtitles.visible || !state.subtitles.text);
        for (const [scene, name, text, lang] of [
          [title, "TitleText", state.title.text, state.title.lang],
          [location, "LocationText", state.location.text, state.location.lang],
          [subtitles, "SubtitlesText", state.subtitles.text, state.subtitles.lang],
        ] as const) {
          if (!scene.root.hidden) {
            const element = scene.get(name);
            if (element.lang !== (lang ?? "")) element.lang = lang ?? "";
            richText.render(element, text, restored);
          }
        }
        setHidden(scenes.get("choices")!.root, !state.choices.visible);
        if (signature !== choiceKey) {
          choiceKey = signature;
          choiceLanguage = root.lang;
          choiceVisible = state.choices.visible;
          choiceItems = state.choices.items.map(({ key, text, enabled, lang }) => ({ key, text, enabled, lang }));
          for (const scene of choiceScenes) {
            richText.releaseWithin(scene.root);
            scene.dispose();
          }
          choiceScenes = [];
          choiceContainer.replaceChildren();
          for (const item of state.choices.visible ? state.choices.items : []) {
            const scene = scenes.get("choices")!.instantiate("Choices/ChoiceItem"),
              button = document.createElement("button");
            button.type = "button";
            button.className = "haneoka-native-choice";
            button.style.height = scene.root.style.height;
            scene.root.style.width = "100%";
            scene.root.style.height = "100%";
            button.disabled = item.enabled === false;
            button.lang = item.lang ?? "";
            button.append(scene.root);
            choiceContainer.append(button);
            choiceScenes.push(scene);
            richText.render(scene.get("UIRubyText"), item.text, true);
            button.addEventListener(
              "click",
              (event) => {
                event.stopPropagation();
                context.actions.dispatch({ type: "choose", key: item.key });
              },
              { signal: events.signal },
            );
          }
        }
      };
      refresh();
    })
    .catch((reason) => {
      if (!disposed) {
        error.hidden = false;
        error.textContent = reason instanceof Error ? reason.message : String(reason);
      }
    });
  function phoneRoot() {
    return root.querySelector(".haneoka-phone");
  }
  let frame = 0;
  const tick = () => {
    if (disposed || context.signal.aborted) return;
    viewport.update();
    refresh();
    frame = document.defaultView?.requestAnimationFrame(tick) ?? 0;
  };
  tick();
  const unsubscribe = context.player.subscribePresentationObserver?.(() => refresh());
  return {
    dispose() {
      disposed = true;
      viewport.dispose();
      portrait.dispose();
      document.defaultView?.cancelAnimationFrame(frame);
      events.abort();
      textSelection.dispose();
      for (const disposeCaption of captionDisposers) disposeCaption();
      captionDisposers.length = 0;
      unsubscribe?.();
      if (typeof subscription === "function") void subscription();
      else if (subscription && "dispose" in subscription) void subscription.dispose();
      phone.dispose();
      richText.dispose();
      for (const scene of scenes.values()) scene.dispose();
      for (const scene of choiceScenes) scene.dispose();
      root.remove();
    },
  };
};
