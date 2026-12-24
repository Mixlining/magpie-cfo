(() => {
  const DEFAULTS = {
    clientVersion: "1.13.0",
    userAgent: "CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
  };
  const SAVE_COOLDOWN_MS = 1100;
  const CONTROL_CHARS_RE = /[\r\n\0]/;
  const INVALID_VERSION_CHARS_RE = /[/\\?#]/;

  const I18N = {
    en: {
      clientVersionLabel: "Client Version",
      clientVersionHint:
        "Sent as the clientVersion header and used in the models API path (default: 1.13.0).",
      userAgentLabel: "User-Agent Override",
      userAgentPlaceholder: "CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
      userAgentHint:
        "Defaults to the official CodeFree-O 1.13.0 User-Agent. Leave empty to omit the custom header and let Bun send its native default.",
      save: "Save",
      reset: "Reset to Defaults",
      saving: "Saving...",
      saved: "Saved. Magpie will restart the plugin host to apply the updated settings.",
      loadErr: "Failed to load options: ",
      saveErr: "Failed to save options: ",
      invalidVersion:
        "Client version must be non-empty and cannot contain control chars, /, \\, ?, #, or '..'.",
      invalidUa: "User-Agent cannot contain control characters.",
      rateLimited: "Please wait a moment before saving again.",
    },
    zh: {
      clientVersionLabel: "客户端版本 (clientVersion)",
      clientVersionHint:
        "用于 chat 请求的 clientVersion 请求头与模型列表接口路径（默认：1.13.0）。",
      userAgentLabel: "User-Agent 覆盖",
      userAgentPlaceholder: "CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
      userAgentHint:
        "默认模拟官方 CodeFree-O 1.13.0 User-Agent；留空时不显式设置，由 Bun 使用原生默认值；客户端原始 UA 始终丢弃。",
      save: "保存",
      reset: "恢复默认",
      saving: "正在保存...",
      saved: "已保存。Magpie 将自动重启插件宿主以应用新配置。",
      loadErr: "读取配置失败：",
      saveErr: "保存配置失败：",
      invalidVersion: "客户端版本不能为空，且不能包含控制字符、/、\\、?、# 或 '..'。",
      invalidUa: "User-Agent 不能包含控制字符。",
      rateLimited: "操作过于频繁，请稍候 1 秒后再保存。",
    },
    "zh-TW": {
      clientVersionLabel: "客戶端版本 (clientVersion)",
      clientVersionHint: "用於 chat 請求的 clientVersion 標頭與模型清單介面路徑（預設：1.13.0）。",
      userAgentLabel: "User-Agent 覆寫",
      userAgentPlaceholder: "CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
      userAgentHint:
        "預設模擬官方 CodeFree-O 1.13.0 User-Agent；留空時不顯式設定，由 Bun 使用原生預設值；客戶端原始 UA 始終丟棄。",
      save: "儲存",
      reset: "還原預設",
      saving: "正在儲存...",
      saved: "已儲存。Magpie 將自動重啟外掛宿主以套用新設定。",
      loadErr: "讀取設定失敗：",
      saveErr: "儲存設定失敗：",
      invalidVersion: "客戶端版本不能為空，且不能包含控制字元、/、\\、?、# 或 '..'。",
      invalidUa: "User-Agent 不能包含控制字元。",
      rateLimited: "操作過於頻繁，請稍候 1 秒後再儲存。",
    },
  };

  function pickStrings(lang) {
    const raw = String(lang || "en").toLowerCase();
    if (raw === "zh-tw" || raw === "zh-hk" || raw === "zh-hant") {
      return I18N["zh-TW"];
    }
    if (raw.startsWith("zh")) {
      return I18N.zh;
    }
    return I18N.en;
  }

  function applyI18n(strings) {
    document.getElementById("label-clientVersion").textContent = strings.clientVersionLabel;
    document.getElementById("hint-clientVersion").textContent = strings.clientVersionHint;
    document.getElementById("label-userAgent").textContent = strings.userAgentLabel;
    document.getElementById("userAgent").setAttribute("placeholder", strings.userAgentPlaceholder);
    document.getElementById("hint-userAgent").textContent = strings.userAgentHint;
    document.getElementById("saveBtn").textContent = strings.save;
    document.getElementById("resetBtn").textContent = strings.reset;
  }

  function setStatus(text, kind) {
    const el = document.getElementById("status");
    el.textContent = text;
    el.className = kind ? `status ${kind}` : "status";
  }

  function validateVersion(value) {
    return (
      Boolean(value) &&
      !CONTROL_CHARS_RE.test(value) &&
      !INVALID_VERSION_CHARS_RE.test(value) &&
      !value.includes("..")
    );
  }

  function validateUa(value) {
    return !CONTROL_CHARS_RE.test(value);
  }

  async function init() {
    const api = globalThis.magpie;
    if (!api) return;

    await api.ready;
    let strings = pickStrings(api.theme?.lang);
    applyI18n(strings);
    api.onTheme((theme) => {
      strings = pickStrings(theme?.lang);
      applyI18n(strings);
    });

    const versionInput = document.getElementById("clientVersion");
    const uaInput = document.getElementById("userAgent");
    const saveBtn = document.getElementById("saveBtn");
    const resetBtn = document.getElementById("resetBtn");

    let existing = {};
    let lastSaveAt = 0;

    try {
      const loaded = await api.options.get();
      if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
        existing = loaded;
      }
      versionInput.value =
        typeof existing.clientVersion === "string" && existing.clientVersion.trim()
          ? existing.clientVersion.trim()
          : DEFAULTS.clientVersion;
      uaInput.value =
        typeof existing.userAgent === "string" ? existing.userAgent : DEFAULTS.userAgent;
    } catch (err) {
      versionInput.value = DEFAULTS.clientVersion;
      uaInput.value = DEFAULTS.userAgent;
      setStatus(strings.loadErr + (err?.message || String(err)), "err");
    }

    async function persist(clientVersion, userAgent) {
      const now = Date.now();
      const waitMs = SAVE_COOLDOWN_MS - (now - lastSaveAt);
      if (lastSaveAt > 0 && waitMs > 0) {
        setStatus(strings.rateLimited, "err");
        return;
      }
      if (!validateVersion(clientVersion)) {
        setStatus(strings.invalidVersion, "err");
        return;
      }
      if (!validateUa(userAgent)) {
        setStatus(strings.invalidUa, "err");
        return;
      }

      saveBtn.disabled = true;
      resetBtn.disabled = true;
      setStatus(strings.saving, "");
      try {
        const next = { ...existing, clientVersion, userAgent };
        const saved = await api.options.set(next);
        lastSaveAt = Date.now();
        existing = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : next;
        versionInput.value = clientVersion;
        uaInput.value = userAgent;
        setStatus(strings.saved, "ok");
      } catch (err) {
        setStatus(strings.saveErr + (err?.message || String(err)), "err");
      } finally {
        saveBtn.disabled = false;
        resetBtn.disabled = false;
      }
    }

    saveBtn.addEventListener("click", () => {
      void persist(versionInput.value.trim(), uaInput.value.trim());
    });

    resetBtn.addEventListener("click", () => {
      void persist(DEFAULTS.clientVersion, DEFAULTS.userAgent);
    });
  }

  void init();
})();
