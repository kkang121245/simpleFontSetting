const { Plugin, PluginSettingTab, Setting, Notice, Modal } = require('obsidian');

const DEFAULT_SETTINGS = {
  fonts: [],
  textFont: '',
  interfaceFont: '',
  monospaceFont: '',
  chatBubbleFont: ''
};

const FONT_DIR = '.obsidian/fonts/uploaded';
const STYLE_ID = 'custom-font-uploader-style';

function debounce(fn, wait) {
  let timer = null;
  const debounced = (...args) => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
  debounced.cancel = () => {
    if (timer) {
      window.clearTimeout(timer);
      timer = null;
    }
  };
  return debounced;
}

const INTERFACE_SELECTORS = [
  'body',
  '.app-container',
  '.workspace-tab-header',
  '.workspace-tab-header-inner-title',
  '.nav-folder-title-content',
  '.nav-file-title-content',
  '.modal',
  '.menu',
  '.menu-item',
  '.suggestion-item',
  '.setting-item',
  '.titlebar',
  '.status-bar',
  '.prompt',
  '.clickable-icon',
  '.ggai-detail',
  '.view-content',
  '.setting-item-name:not(.sfs-list-name)',
  'button',
  '.ggai-detail-tab',
  '.ggai-sidebar-tab',
  'textarea',
  'div[class*="ggai"]:not(.ggai-session-body):not(.ggai-session-translation):not(.ggai-chat-bubble):not(.ggai-chat-para)',
  '[class*="modal"]'
].join(', ');

const TEXT_SELECTORS = [
  '.markdown-source-view',
  '.markdown-preview-view',
  '.markdown-rendered',
  '.cm-editor',
  '.cm-content',
  '.cm-line',
  '.ggai-session-body',
  '.ggai-session-body span',
  '.ggai-session-body p',
  '.ggai-session-translation',
  '.ggai-session-translation span',
  '.ggai-session-translation p'
].join(', ');

const MONOSPACE_SELECTORS = [
  'code',
  'pre',
  '.HyperMD-codeblock',
  '.cm-inline-code',
  '.markdown-rendered code',
  '.cm-content code'
].join(', ');

const CHAT_BUBBLE_SELECTORS = [
  '.ggai-chat-bubble *',
  '.ggai-chat-para',
  '.ggai-chat-bubble p',
  '.ggai-chat-bubble:not(:focus) > p',
  '.ggai-chat-bubble:focus',
  '.ggai-chat-input'
].join(', ');

async function extractFontEntriesFromZip(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);
  const EOCD_SIG = 0x06054b50;
  const CENTRAL_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;

  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('유효한 APK/ZIP 파일이 아닙니다.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  const results = [];
  let offset = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(offset, true) !== CENTRAL_SIG) break;

    const compMethod = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameBytes = bytes.slice(offset + 46, offset + 46 + nameLen);
    const fileName = new TextDecoder().decode(nameBytes);

    if (/\.(ttf|otf)$/i.test(fileName) && view.getUint32(localHeaderOffset, true) === LOCAL_SIG) {
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compressedData = bytes.slice(dataStart, dataStart + compSize);

      let fileData;
      if (compMethod === 0) {
        fileData = compressedData;
      } else if (compMethod === 8 && typeof DecompressionStream !== 'undefined') {
        fileData = await inflateRawDeflate(compressedData);
      } else {
        continue;
      }

      results.push({ name: fileName.split('/').pop(), data: fileData.buffer || fileData });
    }

    offset += 46 + nameLen + extraLen + commentLen;
  }

  return results;
}

async function inflateRawDeflate(compressedUint8) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([compressedUint8]).stream().pipeThrough(ds);
  const arrayBuffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(arrayBuffer);
}

module.exports = class CustomFontUploaderPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.addSettingTab(new FontSettingTab(this.app, this));

    this._resourcePathCache = new Map();
    this._scheduleApplyFonts = debounce(() => this.applyFonts(), 200);

    this.applyFonts();

    this.ensureFontDir();

    this.registerEvent(this.app.workspace.on('css-change', () => this._scheduleApplyFonts()));

    this.app.workspace.onLayoutReady(() => this._scheduleApplyFonts());

    this._bootTimeoutId = window.setTimeout(() => this._scheduleApplyFonts(), 1500);
  }

  onunload() {
    if (this._scheduleApplyFonts) this._scheduleApplyFonts.cancel();
    if (this._bootTimeoutId) window.clearTimeout(this._bootTimeoutId);
    this.removeStyle();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async ensureFontDir() {
    const adapter = this.app.vault.adapter;
    const exists = await adapter.exists(FONT_DIR);
    if (!exists) {
      await adapter.mkdir(FONT_DIR);
    }
  }

  async findAvailablePath(safeName, ext) {
    const adapter = this.app.vault.adapter;
    let path = `${FONT_DIR}/${safeName}${ext}`;
    let counter = 1;
    while (await adapter.exists(path)) {
      path = `${FONT_DIR}/${safeName}_${counter}${ext}`;
      counter++;
    }
    return path;
  }

  async addFontBuffer(originalName, arrayBuffer, options = {}) {
    const adapter = this.app.vault.adapter;
    await this.ensureFontDir();

    const displayNameBase = originalName.replace(/\.(ttf|otf|woff2?|TTF|OTF|WOFF2?)$/i, '');
    const extMatch = originalName.match(/\.[^./]+$/);
    const ext = extMatch ? extMatch[0] : '';
    const safeName = displayNameBase.replace(/[\\/:*?"<>|]/g, '_');
    const targetPath = `${FONT_DIR}/${safeName}${ext}`;

    let path = targetPath;
    const collision = await adapter.exists(targetPath);

    if (collision) {
      const mode = options.resolveConflict ? await options.resolveConflict(originalName) : 'suffix';
      if (mode === 'cancel') return null;
      if (mode === 'suffix') {
        path = await this.findAvailablePath(safeName, ext);
      }
    }

    await adapter.writeBinary(path, arrayBuffer);
    if (this._resourcePathCache) this._resourcePathCache.delete(path);

    const existingEntry = this.settings.fonts.find((f) => f.path === path);
    if (existingEntry) {
      await this.saveSettings();
      this.applyFonts();
      return existingEntry.name;
    }

    let displayName = displayNameBase;
    let i = 1;
    while (this.settings.fonts.some((f) => f.name === displayName)) {
      displayName = `${displayNameBase} (${i++})`;
    }

    this.settings.fonts.push({ name: displayName, path });
    await this.saveSettings();
    return displayName;
  }

  async addFontFile(file, options = {}) {
    const arrayBuffer = await file.arrayBuffer();
    return this.addFontBuffer(file.name, arrayBuffer, options);
  }

  async addFontsFromApk(file) {
    const apkBuffer = await file.arrayBuffer();
    const entries = await extractFontEntriesFromZip(apkBuffer);
    const addedNames = [];
    for (const entry of entries) {
      const name = await this.addFontBuffer(entry.name, entry.data);
      addedNames.push(name);
    }
    return addedNames;
  }

  async removeFont(fontEntry, deleteFile = true) {
    if (deleteFile) {
      const adapter = this.app.vault.adapter;
      try {
        await adapter.remove(fontEntry.path);
      } catch (e) {
      }
    }
    if (this._resourcePathCache) this._resourcePathCache.delete(fontEntry.path);
    this.settings.fonts = this.settings.fonts.filter((f) => f.path !== fontEntry.path);
    if (this.settings.textFont === fontEntry.name) this.settings.textFont = '';
    if (this.settings.interfaceFont === fontEntry.name) this.settings.interfaceFont = '';
    if (this.settings.monospaceFont === fontEntry.name) this.settings.monospaceFont = '';
    if (this.settings.chatBubbleFont === fontEntry.name) this.settings.chatBubbleFont = '';
    await this.saveSettings();
    this.applyFonts();
  }

  async renameFont(fontEntry, newName) {
    const trimmed = (newName || '').trim();
    if (!trimmed || trimmed === fontEntry.name) return false;

    if (this.settings.fonts.some((f) => f !== fontEntry && f.name === trimmed)) {
      new Notice('이미 같은 이름의 폰트가 있습니다.');
      return false;
    }

    const oldName = fontEntry.name;
    const oldPath = fontEntry.path;
    let newPath = oldPath;

    const adapter = this.app.vault.adapter;
    const extMatch = oldPath.match(/\.[^./]+$/);
    const ext = extMatch ? extMatch[0] : '';
    const safeName = trimmed.replace(/[\\/:*?"<>|]/g, '_');

    let candidatePath = `${FONT_DIR}/${safeName}${ext}`;
    if (candidatePath !== oldPath) {
      let counter = 1;
      while (await adapter.exists(candidatePath)) {
        candidatePath = `${FONT_DIR}/${safeName}_${counter}${ext}`;
        counter++;
      }
      try {
        await adapter.rename(oldPath, candidatePath);
        newPath = candidatePath;
      } catch (e) {
        console.error(e);
        new Notice('파일명 변경에 실패해 목록 이름만 변경합니다.');
      }
    }

    fontEntry.name = trimmed;
    fontEntry.path = newPath;

    if (newPath !== oldPath && this._resourcePathCache) {
      this._resourcePathCache.delete(oldPath);
    }

    if (this.settings.textFont === oldName) this.settings.textFont = trimmed;
    if (this.settings.interfaceFont === oldName) this.settings.interfaceFont = trimmed;
    if (this.settings.monospaceFont === oldName) this.settings.monospaceFont = trimmed;
    if (this.settings.chatBubbleFont === oldName) this.settings.chatBubbleFont = trimmed;

    await this.saveSettings();
    this.applyFonts();
    return true;
  }

  async listUnregisteredFonts() {
    const adapter = this.app.vault.adapter;
    let listing;
    try {
      listing = await adapter.list(FONT_DIR);
    } catch (e) {
      return [];
    }
    const registeredPaths = new Set(this.settings.fonts.map((f) => f.path));
    return (listing.files || [])
      .filter((p) => /\.(ttf|otf|woff2?)$/i.test(p) && !registeredPaths.has(p))
      .sort();
  }

  async registerExistingFont(path) {
    const base = path.split('/').pop();
    const baseName = base.replace(/\.(ttf|otf|woff2?)$/i, '');

    let finalName = baseName;
    let i = 1;
    while (this.settings.fonts.some((f) => f.name === finalName)) {
      finalName = `${baseName} (${i++})`;
    }

    this.settings.fonts.push({ name: finalName, path });
    await this.saveSettings();
    return finalName;
  }

  removeStyle() {
    const el = document.getElementById(STYLE_ID);
    if (el) el.remove();
    document.body.style.removeProperty('--font-text-override');
    document.body.style.removeProperty('--font-interface-override');
    document.body.style.removeProperty('--font-monospace-override');
    this._cssVarCache = {};
  }

  applyFonts() {
    const adapter = this.app.vault.adapter;
    if (!this._resourcePathCache) this._resourcePathCache = new Map();

    let css = '';

    for (const font of this.settings.fonts) {
      let resourcePath = this._resourcePathCache.get(font.path);
      if (!resourcePath) {
        resourcePath = adapter.getResourcePath(font.path);
        this._resourcePathCache.set(font.path, resourcePath);
      }
      css += `@font-face { font-family: "${font.name}"; src: url("${resourcePath}"); font-display: swap; }\n`;
    }

    const chatBubbleFontName = this.settings.chatBubbleFont || this.settings.textFont;
    if (chatBubbleFontName) {
      css += `${CHAT_BUBBLE_SELECTORS} { font-family: "${chatBubbleFontName}" !important; }\n`;
    }

    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.head.appendChild(style);
    }

    this._applyCssVar('--font-text-override', this.settings.textFont ? `"${this.settings.textFont}"` : null);
    this._applyCssVar('--font-interface-override', this.settings.interfaceFont ? `"${this.settings.interfaceFont}"` : null);
    this._applyCssVar('--font-monospace-override', this.settings.monospaceFont ? `"${this.settings.monospaceFont}"` : null);

    let forceCss = '';

    const themeVarOverrides = [];
    if (this.settings.interfaceFont) {
      themeVarOverrides.push(`--font-interface-theme: "${this.settings.interfaceFont}" !important;`);
    }
    if (this.settings.textFont) {
      themeVarOverrides.push(`--font-text-theme: "${this.settings.textFont}" !important;`);
    }
    if (this.settings.monospaceFont) {
      themeVarOverrides.push(`--font-monospace-theme: "${this.settings.monospaceFont}" !important;`);
    }
    if (themeVarOverrides.length > 0) {
      forceCss += `body {\n  ${themeVarOverrides.join('\n  ')}\n}\n`;
    }

    if (this.settings.interfaceFont) {
      forceCss += `${INTERFACE_SELECTORS} { font-family: "${this.settings.interfaceFont}" !important; }\n`;
    }
    if (this.settings.textFont) {
      forceCss += `${TEXT_SELECTORS} { font-family: "${this.settings.textFont}" !important; }\n`;
    }
    if (this.settings.monospaceFont) {
      forceCss += `${MONOSPACE_SELECTORS} { font-family: "${this.settings.monospaceFont}" !important; }\n`;
    }

    css += forceCss;
    
    if (style.textContent !== css) {
      style.textContent = css;
    }
  }

  _applyCssVar(name, value) {
    if (this._cssVarCache === undefined) this._cssVarCache = {};
    if (this._cssVarCache[name] === value) return;
    this._cssVarCache[name] = value;
    if (value) {
      document.body.style.setProperty(name, value);
    } else {
      document.body.style.removeProperty(name);
    }
  }
};

class RenameFontModal extends Modal {
  constructor(app, currentName, onSubmit) {
    super(app);
    this.currentName = currentName;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: '폰트 이름 변경' });

    let value = this.currentName;
    const inputSetting = new Setting(contentEl).setName('새 이름').addText((text) => {
      text.setValue(this.currentName);
      text.inputEl.style.width = '100%';
      text.onChange((v) => {
        value = v;
      });
      text.inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        }
      });
      window.setTimeout(() => {
        text.inputEl.focus();
        text.inputEl.select();
      }, 0);
    });
    inputSetting.settingEl.style.padding = '0';

    const submit = () => {
      this.onSubmit(value);
      this.close();
    };

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText('취소').onClick(() => this.close());
      })
      .addButton((btn) => {
        btn.setButtonText('변경').setCta().onClick(submit);
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class FontConflictModal extends Modal {
  constructor(app, fileName, resolve) {
    super(app);
    this.fileName = fileName;
    this.resolve = resolve;
    this._resolved = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: '동일한 이름의 파일이 있습니다' });
    contentEl.createEl('p', {
      text: `업로드 폴더에 "${this.fileName}"와(과) 이름이 같은 파일이 이미 있습니다. 어떻게 할까요?`
    });

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText('취소').onClick(() => this._finish('cancel'));
      })
      .addButton((btn) => {
        btn.setButtonText('새로 등록').onClick(() => this._finish('suffix'));
      })
      .addButton((btn) => {
        btn
          .setButtonText('덮어쓰기')
          .setWarning()
          .onClick(() => this._finish('overwrite'));
      });
    contentEl.createEl('p', {
      text: '새로 등록을 선택하면 파일명 뒤에 숫자가 붙어 별도 폰트로 추가됩니다.',
      cls: 'setting-item-description'
    });
  }

  _finish(mode) {
    this._resolved = true;
    this.resolve(mode);
    this.close();
  }

  onClose() {
    this.contentEl.empty();
    if (!this._resolved) {
      this._resolved = true;
      this.resolve('cancel');
    }
  }
}

class ConfirmDeleteFontModal extends Modal {
  constructor(app, fontName, onConfirm) {
    super(app);
    this.fontName = fontName;
    this.onConfirm = onConfirm;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: '폰트 삭제' });
    contentEl.createEl('p', {
      text: `"${this.fontName}" 폰트를 삭제할 방식을 선택하세요.`
    });

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText('취소').onClick(() => this.close());
      })
      .addButton((btn) => {
        btn.setButtonText('목록만 삭제').onClick(() => {
          this.onConfirm(false);
          this.close();
        });
      })
      .addButton((btn) => {
        btn
          .setButtonText('파일도 삭제')
          .setWarning()
          .onClick(() => {
            this.onConfirm(true);
            this.close();
          });
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class LoadExistingFontsModal extends Modal {
  constructor(app, plugin, onRegistered) {
    super(app);
    this.plugin = plugin;
    this.onRegistered = onRegistered;
  }

  async onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: '폰트 목록' });
    this.listEl = contentEl.createDiv();
    await this.refreshList();
  }

  async refreshList() {
    const { listEl } = this;
    listEl.empty();
    const status = listEl.createEl('p', { text: '불러오는 중...' });

    let files;
    try {
      files = await this.plugin.listUnregisteredFonts();
    } catch (e) {
      status.setText(`목록을 불러오지 못했습니다: ${e.message}`);
      return;
    }

    status.remove();

    if (files.length === 0) {
      listEl.createEl('p', { text: '미등록된 폰트가 없거나, 폴더에 파일이 존재하지 않습니다.' });
      return;
    }

    for (const path of files) {
      const fileName = path.split('/').pop();
      new Setting(listEl).setName(fileName).addButton((btn) => {
        btn
          .setButtonText('추가')
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            const name = await this.plugin.registerExistingFont(path);
            this.plugin.applyFonts();
            new Notice(`폰트 추가됨: ${name}`);
            if (this.onRegistered) this.onRegistered();
            await this.refreshList();
          });
      });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

class FontSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Simple Font Setting' });

    new Setting(containerEl)
      .setName('폰트 파일 업로드')
      .setDesc('.ttf, .otf, .woff, .woff2, .apk 형식의 파일을 불러올 수 있습니다. .apk파일은 내부의 ttf/otf파일을 추출한 후 등록됩니다.')
      .addButton((btn) => {
        btn.setButtonText('파일 선택').onClick(() => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.ttf,.otf,.woff,.woff2,.apk';
          input.onchange = async () => {
            const file = input.files && input.files[0];
            if (!file) return;

            if (/\.apk$/i.test(file.name)) {
              new Notice('APK에서 폰트를 찾는 중...');
              try {
                const names = await this.plugin.addFontsFromApk(file);
                if (names.length === 0) {
                  new Notice('APK 안에서 .ttf/.otf 폰트를 찾지 못했습니다.');
                } else {
                  new Notice(`폰트 ${names.length}개 추가됨: ${names.join(', ')}`);
                }
              } catch (err) {
                console.error(err);
                new Notice(`APK 처리 중 오류: ${err.message}`);
              }
            } else {
              const name = await this.plugin.addFontFile(file, {
                resolveConflict: (originalName) =>
                  new Promise((resolve) => {
                    new FontConflictModal(this.app, originalName, resolve).open();
                  })
              });
              if (name) {
                new Notice(`폰트 추가됨: ${name}`);
              } else {
                new Notice('업로드가 취소되었습니다.');
              }
            }

            this.plugin.applyFonts();
            this.display();
          };
          input.click();
        });
      });

    new Setting(containerEl)
      .setName('폰트 불러오기')
      .setDesc('미등록 상태의 폰트를 조회하고 재등록합니다.')
      .addButton((btn) => {
        btn.setButtonText('폴더에서 불러오기').onClick(() => {
          new LoadExistingFontsModal(this.app, this.plugin, () => this.display()).open();
        });
      });

    containerEl.createEl('h3', { text: '적용할 폰트 선택' });

    const fontNames = this.plugin.settings.fonts.map((f) => f.name);
    const buildDropdown = (settingKey, label, emptyLabel = '(기본값 사용)') => {
      new Setting(containerEl).setName(label).addDropdown((drop) => {
        drop.addOption('', emptyLabel);
        fontNames.forEach((n) => drop.addOption(n, n));
        drop.setValue(this.plugin.settings[settingKey] || '');
        drop.onChange(async (value) => {
          this.plugin.settings[settingKey] = value;
          await this.plugin.saveSettings();
          this.plugin.applyFonts();
        });
      });
    };

    buildDropdown('interfaceFont', '인터페이스 폰트');
    buildDropdown('textFont', '텍스트 폰트');
    buildDropdown('monospaceFont', '모노스페이스 폰트');
    buildDropdown('chatBubbleFont', '채팅 버블 폰트', '(텍스트 폰트 기본값)');

    containerEl.createEl('h3', { text: '업로드된 폰트' });

    if (this.plugin.settings.fonts.length === 0) {
      containerEl.createEl('p', { text: '아직 업로드된 폰트가 없습니다.' });
    }

    for (const font of this.plugin.settings.fonts) {
      const setting = new Setting(containerEl)
        .setName(font.name)
        .addButton((btn) => {
          btn
            .setButtonText('이름변경')
            .onClick(() => {
              new RenameFontModal(this.app, font.name, async (newName) => {
                const renamed = await this.plugin.renameFont(font, newName);
                if (renamed) {
                  new Notice(`폰트 이름이 "${newName.trim()}"(으)로 변경되었습니다.`);
                  this.display();
                }
              }).open();
            });
        })
        .addButton((btn) => {
          btn
            .setButtonText('삭제')
            .setWarning()
            .onClick(() => {
              new ConfirmDeleteFontModal(this.app, font.name, async (deleteFile) => {
                await this.plugin.removeFont(font, deleteFile);
                this.display();
              }).open();
            });
        });
      setting.nameEl.className += 'sfs-list-name';
      setting.nameEl.style.fontFamily = `"${font.name}"`;
      setting.nameEl.style.fontSize = 'calc(var(--font-text-size) - 2px)';
    }
  }
}