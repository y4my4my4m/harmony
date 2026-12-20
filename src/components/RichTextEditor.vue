<template>
  <div 
    ref="editorRef"
    class="rich-text-editor"
    :class="{ 
      'is-empty': !modelValue && !hasContent, 
      'is-focused': isFocused,
      'keyboard-focused': keyboardFocused,
      'single-line': isSingleLine,
      'bordered': bordered
    }"
    role="textbox"
    aria-multiline="true"
    dir="auto"
    spellcheck="true"
    aria-haspopup="listbox"
    aria-invalid="false"
    aria-autocomplete="list"
    :aria-activedescendant="props.autoSuggestActive && props.autoSuggestSelectedId ? props.autoSuggestSelectedId : undefined"
    :aria-controls="props.autoSuggestActive ? 'auto-suggest-listbox' : undefined"
    autocorrect="on"
    data-can-focus="true"
    :aria-label="placeholderText"
    contenteditable="true"
    @beforeinput="handleBeforeInput"
    @input="handleInput"
    @compositionstart="handleCompositionStart"
    @compositionend="handleCompositionEnd"
    @keydown="handleKeyDown"
    @focus="handleFocus"
    @blur="handleBlur"
    @paste="handlePaste"
    @dblclick="handleDoubleClick"
    @copy="handleCopy"
    @cut="handleCut"
    :data-placeholder="placeholderText"
    :style="{
      '--min-height': `${props.minHeight}px`,
      '--max-height': `${props.maxHeight}px`
    }"
  >
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch, nextTick, computed } from 'vue';
import { i18n } from '@/i18n';
import { debug } from '@/utils/debug'
import { parseMarkdownWithMarkers, type MarkdownToken } from '@/utils/markdownParser';
import { splitIntoBlockSegments } from '@/utils/chatBlockquotes';
import { useVisualTheme } from '@/composables/useVisualTheme';
import { useViewport } from '@/composables/useViewport';
import { highlightSyntax } from '@/utils/syntaxHighlighter';
import { getEmojiUrl } from '@/utils/emojiUtils';
import { userDataService } from '@/services/userDataService';
import { currentPack, loadEmojiData, twemojiFileUrl, useUnifiedEmoji } from '@/services/unifiedEmojiService';
import { hasEmojiSequence, splitEmojiSequences } from '@/utils/unicodeEmoji';
import { roleService } from '@/services/RoleService';
import { roleColor, roleColorWithAlpha } from '@/utils/profileColor';
import { useServerChannelStore } from '@/stores/useServerChannel';
import { useUndoRedo, type UndoState } from '@/composables/useUndoRedo';
import { findEmojiByName } from '@/services/emojiShortcodeResolver';
import { applyInlineFormatToggle, type InlineFormatKind } from '@/utils/richTextFormatting';
import { createImeKeyFilter, historyShortcut, isImeKeyEvent } from '@/utils/editorShortcuts';
import { HANDLE_PATTERN } from '@/utils/mentionGrammar';
import { parseMatrixMentionToken } from '@/utils/matrixMentions';
import { bridgedMentionName, bridgedMentionPlatform, bridgedMentionTitle, type BridgedMentionLike } from '@/utils/bridgedMentions';
import { isEscapedAt } from '@/utils/markupEscapes';
import { editorSpaces, linearize, offsetForPoint, plainTextOf, pointForOffset } from '@/utils/editorText';
import { linkPasteText } from '@/utils/maskedLinks';
import { HERE_ROLE_ID } from '@/utils/hereMention';
import { isMassMentionWord } from '@/utils/massMentions';
import { absentLocalHandleCount, localHandleExists, requestLocalHandle } from '@/utils/localHandleLookup';
import { runtimeConfig } from '@/services/runtimeConfig';
import { pastedText, writeTokenTextToClipboard } from '@/utils/emojiClipboard';
import { focusFromNavigationKey, trackNavigationKeys } from '@/utils/a11y/focus';
import { attachTapToCaret, isAndroidUserAgent } from '@/utils/tapToCaret';

interface Props {
  modelValue: string;
  placeholder?: string;
  maxHeight?: number;
  minHeight?: number;
  /** Border with hover/focus states: harmony-primary-alpha on hover, harmony-primary on focus. */
  bordered?: boolean;
  /**
   * Suggestions show in the listbox #auto-suggest-listbox. role=textbox takes
   * no aria-expanded (ARIA 1.2): while active, aria-controls names the listbox
   * and aria-activedescendant its selected option; the composer announces the
   * count.
   */
  autoSuggestActive?: boolean;
  autoSuggestSelectedId?: string;
}

interface Emits {
  (e: 'update:modelValue', value: string): void;
  (e: 'input', event: Event): void;
  (e: 'keydown', event: KeyboardEvent): void;
  (e: 'focus', event: FocusEvent): void;
  (e: 'blur', event: FocusEvent): void;
  (e: 'cursor-position-changed', position: number): void;
  (e: 'paste', event: ClipboardEvent): void;
}

const props = withDefaults(defineProps<Props>(), {
  maxHeight: 200,
  minHeight: 44,
  bordered: false
});

const t = i18n.global.t;
const placeholderText = computed(() => props.placeholder ?? t('message.composerPlaceholder'));

const emit = defineEmits<Emits>();

const { isMobileViewport, isTouchOnly } = useViewport();

const editorRef = ref<HTMLDivElement>();
// The editor can sit in the call pop-out window: selection and focus are its document's.
const editorDocument = (): Document => editorRef.value?.ownerDocument ?? document;
const editorSelection = (): Selection | null => editorDocument().getSelection();
const isFocused = ref(false);
const keyboardFocused = ref(false);
trackNavigationKeys();
const serverChannelStore = useServerChannelStore();
// `:name:` emoji resolve through emojiShortcodeResolver.findEmojiByName; unicode emoji draw
// as Twemoji under the Twemoji pack (twemojiFileUrl), as sent messages draw them.
const { isLoaded: unifiedLoaded } = useUnifiedEmoji();
const isTwemojiPack = computed(() => currentPack.value === 'twemoji');
const isRendering = ref(false);
// An IME composition is open. The composed text's DOM belongs to the IME: a rebuild
// (renderContent) ends the composition, the browser commits the half-converted text
// and every later update of it lands beside that copy. Typing and late emoji data do not
// rebuild until compositionend; a parent's own text change (a picked suggestion) does.
let composing = false;
const skipNextWatch = ref(false); // Suppresses the modelValue watcher for one cycle during manual render
const undoRedo = useUndoRedo({ maxHistory: 100, groupingDelayMs: 300 });
const visualTheme = useVisualTheme();

// Role ID → { name, color } for rendering role mentions.
const roleDisplayCache = new Map<string, { name: string; color: string | null }>([
  [HERE_ROLE_ID, { name: HERE_ROLE_ID, color: null }],
]);

async function resolveRoleDisplay(roleId: string): Promise<{ name: string; color: string | null }> {
  if (roleDisplayCache.has(roleId)) return roleDisplayCache.get(roleId)!;
  const serverId = serverChannelStore.currentServerId;
  if (serverId) {
    try {
      const roles = await roleService.getRolesForServer(serverId);
      for (const role of roles) {
        roleDisplayCache.set(role.id, { name: role.name.replace(/^@/, ''), color: roleColor(role.color) });
      }
      if (roleDisplayCache.has(roleId)) return roleDisplayCache.get(roleId)!;
    } catch { /* fall through */ }
  }
  try {
    const role = await roleService.getRole(roleId);
    if (role) {
      const entry = { name: role.name.replace(/^@/, ''), color: roleColor(role.color) };
      roleDisplayCache.set(roleId, entry);
      return entry;
    }
  } catch { /* fall through */ }
  return { name: t('message.unknownRole'), color: null };
}

function getCachedRoleDisplay(roleId: string): { name: string; color: string | null } | null {
  return roleDisplayCache.get(roleId) || null;
}

const hasContent = computed(() => {
  return !!props.modelValue?.trim();
});

const isSingleLine = computed(() => {
  return !props.modelValue.includes('\n');
});

// Text and caret offsets come from one walk of the DOM (utils/editorText): a separate
// offset walk that skipped the line breaks of block elements put the caret and Ctrl+B
// markers a line off inside fenced code and multi-line quotes.
const getPlainText = (): string => {
  if (!editorRef.value) return '';
  return plainTextOf(linearize(editorRef.value));
};

const getPlainTextOffsetForPoint = (
  root: HTMLElement,
  targetContainer: Node,
  targetOffset: number,
): number => offsetForPoint(linearize(root), root, targetContainer, targetOffset);

const getSelectionOffsets = (): { start: number; end: number } => {
  if (!editorRef.value) return { start: 0, end: 0 };

  const selection = editorSelection();
  if (!selection || selection.rangeCount === 0) return { start: 0, end: 0 };

  const range = selection.getRangeAt(0);
  const lin = linearize(editorRef.value);
  const start = offsetForPoint(lin, editorRef.value, range.startContainer, range.startOffset);
  const end = offsetForPoint(lin, editorRef.value, range.endContainer, range.endOffset);
  return { start, end: Math.max(start, end) };
};

const setSelectionOffsets = (selStart: number, selEnd: number) => {
  if (!editorRef.value) return;

  const selection = editorSelection();
  if (!selection) return;

  const lin = linearize(editorRef.value);
  const startPoint = pointForOffset(lin, editorRef.value, selStart);
  const endPoint = pointForOffset(lin, editorRef.value, selEnd);

  try {
    const range = editorDocument().createRange();
    if (startPoint.node.nodeType === Node.TEXT_NODE) {
      range.setStart(
        startPoint.node,
        Math.min(startPoint.offset, startPoint.node.textContent?.length || 0),
      );
    } else {
      range.setStart(startPoint.node, Math.min(startPoint.offset, startPoint.node.childNodes.length));
    }
    if (endPoint.node.nodeType === Node.TEXT_NODE) {
      range.setEnd(
        endPoint.node,
        Math.min(endPoint.offset, endPoint.node.textContent?.length || 0),
      );
    } else {
      range.setEnd(endPoint.node, Math.min(endPoint.offset, endPoint.node.childNodes.length));
    }
    selection.removeAllRanges();
    selection.addRange(range);
  } catch (e) {
    debug.warn('Error setting selection offsets:', e);
  }
};

const getCursorPosition = (): number => {
  if (!editorRef.value) return 0;

  const selection = editorSelection();
  if (!selection || selection.rangeCount === 0) return 0;

  const range = selection.getRangeAt(0);
  return getPlainTextOffsetForPoint(
    editorRef.value,
    range.startContainer,
    range.startOffset,
  );
};

const setCursorPosition = (targetPosition: number) => {
  if (!editorRef.value) return;

  debug.log('setCursorPosition called with:', targetPosition);
  setSelectionOffsets(targetPosition, targetPosition);
};

// After the last character as drawn: a local mention's pill drops its domain, so the
// drawn text can be shorter than the value.
const moveCaretToEnd = () => setCursorPosition(getPlainText().length);

/**
 * An emoji atom of a unicode sequence: non-editable, so the caret steps over the whole
 * sequence and Backspace removes it whole. The sequence stays its text, drawn transparent
 * over the Twemoji image as background: the field's value, an input method's surrounding text
 * and a screen reader hold the characters, as with the System pack. It reads as `sequence`
 * (utils/editorText).
 */
const createUnicodeEmojiAtom = (sequence: string, url: string): HTMLElement => {
  const span = document.createElement('span');
  span.className = 'editor-emoji editor-twemoji';
  span.contentEditable = 'false';
  span.setAttribute('data-unicode', sequence);
  span.style.backgroundImage = `url("${url}")`;
  span.textContent = sequence;
  return span;
};

/** `text` as a text node, or under the Twemoji pack text nodes and an atom per emoji Twemoji draws. */
const emojiText = (text: string): Node => {
  if (!text || !isTwemojiPack.value || !hasEmojiSequence(text)) return document.createTextNode(text);
  if (!unifiedLoaded.value) {
    // The file map arrives with the emoji data; its watcher renders again.
    void loadEmojiData();
    return document.createTextNode(text);
  }
  const fragment = document.createDocumentFragment();
  let plain = '';
  for (const run of splitEmojiSequences(text)) {
    const url = run.emoji ? twemojiFileUrl(run.text) : null;
    if (!url) {
      plain += run.text;
      continue;
    }
    if (plain) fragment.appendChild(document.createTextNode(plain));
    plain = '';
    fragment.appendChild(createUnicodeEmojiAtom(run.text, url));
  }
  if (plain) fragment.appendChild(document.createTextNode(plain));
  return fragment;
};

/**
 * A text node outside a code block holds an emoji Twemoji draws: typed, composed or dropped in
 * since the last render. False under the System pack.
 */
const hasUndrawnEmoji = (): boolean => {
  if (!editorRef.value || !isTwemojiPack.value) return false;
  const walker = editorDocument().createTreeWalker(editorRef.value, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = (node as Text).data;
    if (!hasEmojiSequence(data) || node.parentElement?.closest('.editor-twemoji, .editor-codeblock-wrapper')) continue;
    if (!unifiedLoaded.value) {
      void loadEmojiData();
      return false;
    }
    if (splitEmojiSequences(data).some((run) => run.emoji && twemojiFileUrl(run.text))) return true;
  }
  return false;
};

/** Pill of a bridged person's token: `@name`, the token kept for getPlainText. Null for a malformed token. */
const bridgedTokenPill = (token: string): HTMLElement | null => {
  let part: BridgedMentionLike | null = null;
  const matrix = token.startsWith('<@matrix:') ? parseMatrixMentionToken(token) : null;
  if (matrix) part = { userId: matrix.id, username: matrix.username, bridgeSource: 'matrix' };
  const discord = /^@d!(\d+):([a-zA-Z0-9_.-]+)$/.exec(token);
  if (discord) part = { userId: discord[1], username: discord[2], bridgeSource: 'discord' };
  const platform = bridgedMentionPlatform(part);
  if (!part || !platform) return null;
  const span = document.createElement('span');
  span.className = 'editor-mention editor-bridged-mention';
  span.contentEditable = 'false';
  span.setAttribute('data-display-text', token);
  span.textContent = `@${bridgedMentionName(part, platform)}`;
  span.title = bridgedMentionTitle(part, platform);
  return span;
};

const processMentionsInText = (text: string): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  
  // Pre-scan URL ranges; @mentions inside a URL stay plain text,
  // e.g. https://mastodon.social/@user/12345
  const urlRanges: Array<{ start: number; end: number }> = [];
  const preUrlRegex = /\bhttps?:\/\/\S+/g;
  let urlScan;
  while ((urlScan = preUrlRegex.exec(text)) !== null) {
    urlRanges.push({ start: urlScan.index, end: urlScan.index + urlScan[0].length });
  }
  const isInsideUrl = (pos: number): boolean =>
    urlRanges.some(r => pos >= r.start && pos < r.end);

  // Alternation order: bridged tokens, role mention, then user mention; `@d!` precedes the handle `@d`.
  // <@matrix:%40u%3Ahs>  Matrix person (URI-encoded MXID)
  // @d!ID:username      Discord person
  // @role:UUID          role
  // @role:here          @here
  // @username@domain    remote user
  // @username           local user
  const mentionRegex = new RegExp(
    `(<@matrix:[^<>\\s]*>)|(@d!\\d+:[a-zA-Z0-9_.-]+)|((?<!\\\\)@role:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|${HERE_ROLE_ID}(?![\\p{L}\\p{N}_-])))|(${HANDLE_PATTERN})`,
    'gu',
  );
  
  let lastIndex = 0;
  let match;
  
  while ((match = mentionRegex.exec(text)) !== null) {
    if (isInsideUrl(match.index)) continue;
    const matchStart = match.index;
    const matchEnd = match.index + match[0].length;
    
    if (matchStart > lastIndex) {
      const textBefore = text.substring(lastIndex, matchStart);
      fragment.appendChild(emojiText(editorSpaces(textBefore)));
    }
    
    if (match[1] || match[2]) {
      const pill = isEscapedAt(text, matchStart) ? null : bridgedTokenPill(match[0]);
      fragment.appendChild(pill ?? document.createTextNode(match[0]));
    } else if (match[3]) {
      // Displays @RoleName; @role:UUID is retained for extraction.
      const roleId = match[4];
      const cached = getCachedRoleDisplay(roleId);
      const rawName = cached?.name || 'loading...';
      const roleName = rawName.replace(/^@/, '');
      const pillColor = cached?.color;

      const span = document.createElement('span');
      span.className = 'editor-mention editor-role-mention';
      span.contentEditable = 'false';
      span.setAttribute('data-role-id', roleId);
      span.setAttribute('data-display-text', match[0]); // @role:UUID for getPlainText
      span.textContent = `@${roleName}`;
      if (pillColor) {
        span.style.color = pillColor;
        span.style.backgroundColor = roleColorWithAlpha(pillColor, '1a') ?? '';
      }

      // Uncached: resolve asynchronously, then patch the element in place.
      if (!cached) {
        resolveRoleDisplay(roleId).then(() => {
          if (editorRef.value && !isRendering.value) {
            const el = editorRef.value.querySelector(`[data-role-id="${roleId}"]`);
            if (el) {
              const resolved = getCachedRoleDisplay(roleId);
              if (resolved) {
                el.textContent = `@${resolved.name.replace(/^@/, '')}`;
                if (resolved.color) {
                  (el as HTMLElement).style.color = resolved.color;
                  (el as HTMLElement).style.backgroundColor = roleColorWithAlpha(resolved.color, '1a') ?? '';
                }
              }
            }
          }
        });
      }
      fragment.appendChild(span);
    } else if (match[5]) {
      // A match ending at end-of-text is an in-progress autosuggest query and
      // stays text: in "@username test @use", "@use" is not yet a pill.
      if (matchEnd === text.length) {
        fragment.appendChild(document.createTextNode(editorSpaces(match[0])));
        lastIndex = matchStart; // Held back so the trailing-text branch emits it
      } else if (!match[7] && isMassMentionWord(match[6])) {
        // Bare @everyone and @here name no user; the send path decides ping or text.
        fragment.appendChild(document.createTextNode(match[0]));
      } else if (namesNoLocalAccount(match[6], match[7]?.toLowerCase())) {
        // Text, as the send path stores it (unifiedContentProcessing).
        fragment.appendChild(document.createTextNode(match[0]));
      } else {
        const username = match[6];
        const domain = match[7]?.toLowerCase();
        const mentionElement = createMentionElementFromDisplay(match[0], username, domain);
        fragment.appendChild(mentionElement);
      }
    }
    
    lastIndex = matchEnd;
  }
  
  if (lastIndex < text.length) {
    fragment.appendChild(emojiText(editorSpaces(text.substring(lastIndex))));
  }
  
  return fragment;
};

// A local handle is a pill until a lookup finds no account under that exact username, the
// match the send path makes. A cached profile counts only under the exact username: the cache
// matches case-insensitively, the send path does not.
const namesNoLocalAccount = (username: string, domain?: string): boolean => {
  const localDomain = ((runtimeConfig.domain as string) || '').toLowerCase();
  if (domain && domain !== localDomain) return false;
  const cachedId = userDataService.findUserIdByUsername(username, domain);
  if (cachedId && userDataService.getUserProfile(cachedId)?.username === username) return false;
  const exists = localHandleExists(username);
  if (exists === undefined) requestLocalHandle(username);
  return exists === false;
};

const createMentionElementFromDisplay = (displayText: string, username: string, domain?: string): HTMLElement => {
  const span = document.createElement('span');
  span.className = 'editor-mention';
  span.contentEditable = 'false'; // Mention is atomic; caret cannot enter it
  
  let userId: string | null = null;
  let userProfile: any = null;
  let isLocal = false;
  let actualDomain = domain;
  
  try {
    userId = userDataService.findUserIdByUsername(username, domain);
    if (userId) {
      userProfile = userDataService.getUserProfile(userId);
      isLocal = userProfile?.is_local || false;
      actualDomain = userProfile?.domain || domain;
    }
  } catch (error) {
    debug.error('Error looking up user for mention:', error);
  }
  
  // Display text uses the @ separator regardless of what the user typed.
  // A local @everyone or @here keeps its host: bare, it is the mass mention.
  const normalizedDisplayText = isLocal && !isMassMentionWord(username)
    ? `@${username}` 
    : (domain ? `@${username}@${domain}` : `@${username}`);
  
  span.setAttribute('data-type', 'mention');
  span.setAttribute('data-username', username);
  span.setAttribute('data-display-text', normalizedDisplayText);
  
  if (userId) {
    span.setAttribute('data-userid', userId);
  }
  if (actualDomain) {
    span.setAttribute('data-domain', actualDomain);
  }
  span.setAttribute('data-islocal', isLocal.toString());
  
  span.textContent = normalizedDisplayText;
  
  return span;
};

const appendTextWithBlockquotes = (text: string, target: DocumentFragment | HTMLElement) => {
  const greentextEnabled = visualTheme.currentSettings.value.greentextEnabled !== false;
  const segments = splitIntoBlockSegments(text, { greentext: greentextEnabled });

  segments.forEach((segment, segmentIndex) => {
    if (segmentIndex > 0) {
      // A block ends its own line; a <br> after it renders as an empty line.
      const last = target.lastChild as HTMLElement | null;
      if (last?.classList?.contains('editor-codeblock-wrapper')) {
        last.setAttribute('data-line-after', '1');
      } else if (!last?.classList?.contains('editor-blockquote')) {
        target.appendChild(document.createElement('br'));
      }
    }

    if (segment.type === 'text') {
      appendFormattedText(segment.content, target);
    } else if (segment.type === 'greentext') {
      appendGreentext(target, segment.lines);
    } else if (target instanceof DocumentFragment) {
      appendBlockquote(target, segment.lines, segment.multiLine);
    } else {
      const inner = document.createDocumentFragment();
      appendBlockquote(inner, segment.lines, segment.multiLine);
      target.appendChild(inner);
    }
  });

  // An empty last line takes height and holds the caret only with a <br> of its own.
  const lastSegment = segments[segments.length - 1];
  if (lastSegment?.type === 'text' && (lastSegment.content === '' || lastSegment.content.endsWith('\n'))) {
    target.appendChild(document.createElement('br'));
  }
};

const appendGreentext = (target: DocumentFragment | HTMLElement, lines: string[]) => {
  lines.forEach((line, index) => {
    if (index > 0) target.appendChild(document.createElement('br'));
    const span = document.createElement('span');
    span.className = 'editor-greentext';
    appendFormattedText(line, span);
    target.appendChild(span);
  });
};

const appendFormattedText = (text: string, target: DocumentFragment | HTMLElement) => {
  const tokens = parseMarkdownWithMarkers(text);
  let codeBlock: HTMLElement | null = null;
  tokens.forEach((token) => {
    if (token.type === 'text') {
      let content = token.content;
      // A fenced block ends its own line; the line break after its closing fence renders as nothing.
      if (codeBlock && content.startsWith('\n')) {
        codeBlock.setAttribute('data-line-after', '1');
        content = content.slice(1);
      }
      codeBlock = null;
      const lines = content.split('\n');
      lines.forEach((line, index) => {
        if (line) {
          target.appendChild(processMentionsInText(line));
        }
        if (index < lines.length - 1) {
          target.appendChild(document.createElement('br'));
        }
      });
    } else {
      const el = createElementFromToken(token);
      target.appendChild(el);
      codeBlock = token.type === 'codeblock' ? (el as HTMLElement) : null;
    }
  });
};

const appendBlockquote = (
  target: DocumentFragment,
  lines: string[],
  multiLine = false,
) => {
  const block = document.createElement('div');
  block.className = 'editor-blockquote';
  block.setAttribute('data-quote-mode', multiLine ? 'multi' : 'single');

  lines.forEach((line, index) => {
    const lineEl = document.createElement('div');
    lineEl.className = 'editor-blockquote-line';
    const prefix = multiLine ? (index === 0 ? '>>> ' : '') : '> ';
    lineEl.setAttribute('data-prefix', prefix);

    if (prefix) {
      const marker = document.createElement('span');
      marker.className = 'editor-marker';
      marker.textContent = prefix;
      lineEl.appendChild(marker);
    }

    const contentWrap = document.createElement('span');
    contentWrap.className = 'editor-blockquote-content';
    appendFormattedText(line, contentWrap);
    if (!contentWrap.lastChild) contentWrap.appendChild(document.createElement('br'));

    lineEl.appendChild(contentWrap);
    block.appendChild(lineEl);
  });

  target.appendChild(block);
};

const renderContent = (text: string, skipCursorRestore = false) => {
  debug.log('renderContent called with:', text, 'skipCursorRestore:', skipCursorRestore);
  if (!editorRef.value || isRendering.value) {
    debug.log('renderContent early return:', { hasEditor: !!editorRef.value, isRendering: isRendering.value });
    return;
  }
  
  isRendering.value = true;
  const currentCursorPos = getCursorPosition();
  debug.log('Current cursor position:', currentCursorPos);
  
  editorRef.value.innerHTML = '';
  debug.log('Cleared editor content');
  
  if (!text || text.trim().length === 0) {
    // Editor must hold no nodes, not even <br>, for the CSS :empty:before
    // placeholder to show.
    nextTick(() => {
      if (editorRef.value) {
        editorRef.value.innerHTML = '';
      }
    });
    isRendering.value = false;
    return;
  }
  
  // Blockquote segmentation runs before markdown tokenization so tokens inside
  // `> ...` lines land inside the blockquote element.
  // A `> ` at column 0 inside a fenced ``` block is still treated as a quote;
  // `\>` escapes it.
  const fragment = document.createDocumentFragment();
  appendTextWithBlockquotes(text, fragment);
  
  // An empty fragment leaves the editor with no nodes so the CSS
  // :empty:before placeholder shows.
  if (fragment.hasChildNodes()) {
    editorRef.value.appendChild(fragment);
  } else {
    editorRef.value.innerHTML = '';
  }
  
  if (!skipCursorRestore) {
    nextTick(() => {
      if (editorRef.value && (editorDocument().activeElement === editorRef.value ||
          editorRef.value.contains(editorDocument().activeElement))) {
        debug.log('Restoring cursor position to:', currentCursorPos);
        setCursorPosition(currentCursorPos);
      }
      isRendering.value = false;
    });
  } else {
    debug.log('Skipping cursor restore, will be set externally');
    nextTick(() => {
      isRendering.value = false;
    });
  }
};

const createElementFromToken = (token: MarkdownToken): Node => {
  switch (token.type) {
    case 'text':
      return emojiText(token.content);
      
    case 'bold': {
      const span = document.createElement('span');
      span.className = 'editor-bold-wrapper';
      
      const startMarker = document.createElement('span');
      startMarker.className = 'editor-marker';
      startMarker.textContent = '**';
      
      const content = document.createElement('span');
      content.className = 'editor-bold-content';
      if (token.children) {
        for (const child of token.children) {
          content.appendChild(createElementFromToken(child));
        }
      } else {
        content.appendChild(emojiText(token.content));
      }
      
      const endMarker = document.createElement('span');
      endMarker.className = 'editor-marker';
      endMarker.textContent = '**';
      
      span.appendChild(startMarker);
      span.appendChild(content);
      span.appendChild(endMarker);
      return span;
    }
    
    case 'italic': {
      const span = document.createElement('span');
      span.className = 'editor-italic-wrapper';
      
      const startMarker = document.createElement('span');
      startMarker.className = 'editor-marker';
      startMarker.textContent = '*';
      
      const content = document.createElement('span');
      content.className = 'editor-italic-content';
      if (token.children) {
        for (const child of token.children) {
          content.appendChild(createElementFromToken(child));
        }
      } else {
        content.appendChild(emojiText(token.content));
      }
      
      const endMarker = document.createElement('span');
      endMarker.className = 'editor-marker';
      endMarker.textContent = '*';
      
      span.appendChild(startMarker);
      span.appendChild(content);
      span.appendChild(endMarker);
      return span;
    }
    
    case 'underline': {
      const span = document.createElement('span');
      span.className = 'editor-underline-wrapper';
      
      const startMarker = document.createElement('span');
      startMarker.className = 'editor-marker';
      startMarker.textContent = '__';
      
      const content = document.createElement('span');
      content.className = 'editor-underline-content';
      if (token.children) {
        for (const child of token.children) {
          content.appendChild(createElementFromToken(child));
        }
      } else {
        content.appendChild(emojiText(token.content));
      }
      
      const endMarker = document.createElement('span');
      endMarker.className = 'editor-marker';
      endMarker.textContent = '__';
      
      span.appendChild(startMarker);
      span.appendChild(content);
      span.appendChild(endMarker);
      return span;
    }
    
    case 'strikethrough': {
      const span = document.createElement('span');
      span.className = 'editor-strikethrough-wrapper';
      
      const startMarker = document.createElement('span');
      startMarker.className = 'editor-marker';
      startMarker.textContent = '~~';
      
      const content = document.createElement('span');
      content.className = 'editor-strikethrough-content';
      if (token.children) {
        for (const child of token.children) {
          content.appendChild(createElementFromToken(child));
        }
      } else {
        content.appendChild(emojiText(token.content));
      }
      
      const endMarker = document.createElement('span');
      endMarker.className = 'editor-marker';
      endMarker.textContent = '~~';
      
      span.appendChild(startMarker);
      span.appendChild(content);
      span.appendChild(endMarker);
      return span;
    }
    
    case 'code': {
      const span = document.createElement('span');
      span.className = 'editor-code-wrapper';
      
      const startMarker = document.createElement('span');
      startMarker.className = 'editor-marker';
      startMarker.textContent = '`';
      
      const content = document.createElement('span');
      content.className = 'editor-code-content';
      // Sent messages draw emoji inside inline code; fenced blocks keep their characters.
      content.appendChild(emojiText(token.content));
      
      const endMarker = document.createElement('span');
      endMarker.className = 'editor-marker';
      endMarker.textContent = '`';
      
      span.appendChild(startMarker);
      span.appendChild(content);
      span.appendChild(endMarker);
      return span;
    }
    
    case 'codeblock': {
      const div = document.createElement('div');
      div.className = 'editor-codeblock-wrapper';
      // The fence's line breaks, after "```lang" and before the closing "```", are the
      // block's own; the content holds only the code's lines (utils/editorText).
      const language = token.language || '';
      let code = token.content;
      const closeNewline = code.endsWith('\n');
      if (closeNewline) code = code.slice(0, -1);
      div.setAttribute('data-open-newline', (token.raw ?? '').startsWith('```' + language + '\n') ? '1' : '0');
      div.setAttribute('data-close-newline', closeNewline ? '1' : '0');
      
      const startMarker = document.createElement('div');
      startMarker.className = 'editor-codeblock-start';
      
      const startMarkerContent = document.createElement('span');
      startMarkerContent.className = 'editor-marker';
      startMarkerContent.textContent = '```' + (token.language || '');
      startMarker.appendChild(startMarkerContent);
      
      const content = document.createElement('div');
      content.className = 'editor-codeblock-content';
      
      const tokens = highlightSyntax(code, token.language);
      tokens.forEach(syntaxToken => {
        if (syntaxToken.content.includes('\n')) {
          const lines = syntaxToken.content.split('\n');
          lines.forEach((line, index) => {
            if (line) {
              const span = document.createElement('span');
              span.className = syntaxToken.className;
              span.textContent = line;
              content.appendChild(span);
            }
            if (index < lines.length - 1) {
              content.appendChild(document.createElement('br'));
            }
          });
        } else {
          const span = document.createElement('span');
          span.className = syntaxToken.className;
          span.textContent = syntaxToken.content;
          content.appendChild(span);
        }
      });
      if (!content.lastChild || content.lastChild.nodeName === 'BR') {
        content.appendChild(document.createElement('br'));
      }
      
      const endMarker = document.createElement('div');
      endMarker.className = 'editor-codeblock-end';
      
      const endMarkerContent = document.createElement('span');
      endMarkerContent.className = 'editor-marker';
      endMarkerContent.textContent = '```';
      endMarker.appendChild(endMarkerContent);
      
      div.appendChild(startMarker);
      div.appendChild(content);
      div.appendChild(endMarker);
      return div;
    }
    
    case 'link': {
      // `[label](url)` keeps its markers as text: the caret moves through it as typed.
      const span = document.createElement('span');
      span.className = 'editor-link-wrapper';
      const piece = (className: string, text: string) => {
        const el = document.createElement('span');
        el.className = className;
        el.appendChild(className === 'editor-link-label' ? emojiText(text) : document.createTextNode(text));
        span.appendChild(el);
      };
      piece('editor-marker', token.image ? '![' : '[');
      piece('editor-link-label', token.content);
      piece('editor-marker', '](');
      piece('editor-link-url', token.destination ?? '');
      piece('editor-marker', ')');
      return span;
    }

    case 'emoji': {
      const emoji = findEmojiByName(token.content) as any;
      if (emoji) {
        const span = document.createElement('span');
        span.className = 'editor-emoji';
        span.contentEditable = 'false';
        span.setAttribute('data-emoji', token.content);
        
        if (emoji.url) {
          // Custom or SVG emoji renders as an image.
          const img = document.createElement('img');
          img.src = getEmojiUrl(emoji.url, 48);
          img.alt = `:${token.content}:`;
          img.className = 'emoji-image';
          img.draggable = false;
          span.appendChild(img);
        } else if (emoji.native) {
          // Native unicode emoji.
          span.className = 'editor-emoji native-emoji';
          span.textContent = emoji.native;
        } else {
          return document.createTextNode(`:${token.content}:`);
        }
        
        return span;
      } else {
        return document.createTextNode(`:${token.content}:`);
      }
    }
    
    default:
      return emojiText(token.content);
  }
};

const applyUndoState = (state: UndoState) => {
  skipNextWatch.value = true;
  emit('update:modelValue', state.text);
  renderContent(state.text, true);
  nextTick(() => {
    setCursorPosition(state.cursorPosition);
    autoExpand();
  });
};

// Guard for renderContent: true when `text` may produce extra DOM - bold,
// italic, underline, strikethrough, inline code, blockquote, greentext,
// fenced code, role mention. Markers stay visible in the rendered editor, so
// a partial marker such as a lone `*` also matches.
const hasFormattableMarkers = (text: string): boolean => {
  if (!text) return false;
  if (/[*_~`]/.test(text)) return true;
  if (/^\s*>/m.test(text)) return true;
  if (/```/.test(text)) return true;
  if (/@role:(?:[a-f0-9-]+|here)/i.test(text)) return true;
  if (text.includes('](')) return true;
  return false;
};

// compositionend arrived and its render has not run yet.
let compositionRenderPending = false;

const imeKeys = createImeKeyFilter();

const handleCompositionStart = () => {
  composing = true;
  imeKeys.compositionStart();
};

const handleCompositionEnd = (event: CompositionEvent) => {
  composing = false;
  imeKeys.compositionEnd(event);
  compositionRenderPending = true;
  // WebKit fires compositionend before the input event of the committed text.
  setTimeout(() => {
    if (compositionRenderPending && editorRef.value) handleInput();
  }, 0);
};

const handleInput = (event?: Event) => {
  if (isRendering.value) return; // Prevent recursion

  const text = getPlainText();
  emit('update:modelValue', text);
  if (event) emit('input', event);

  const cursorPos = getCursorPosition();
  emit('cursor-position-changed', cursorPos);

  // Mid-composition text is provisional: no undo step and no rebuild until it commits.
  if (composing || (event as InputEvent | undefined)?.isComposing) {
    autoExpand();
    return;
  }
  compositionRenderPending = false;

  undoRedo.pushState(text, cursorPos);

  // Render is driven from input, not the modelValue watcher: the watcher
  // short-circuits when the new value equals the editor's plain text, which
  // holds immediately after a keystroke. Gated on hasFormattableMarkers and a
  // newly entered emoji so plain text typing skips the rebuild. renderContent
  // restores the caret.
  if (hasFormattableMarkers(text) || hasUndrawnEmoji()) {
    renderContent(text, false);
  }

  // Browsers leave a stray <br> after deleting all content; clear it so the
  // placeholder shows.
  const hasNoContent = !text || text.trim().length === 0;
  if (hasNoContent) {
    nextTick(() => {
      if (editorRef.value) {
        const hasOnlyWhitespace = editorRef.value.textContent?.trim().length === 0;
        if (hasOnlyWhitespace && editorRef.value.innerHTML.trim() !== '') {
          editorRef.value.innerHTML = '';
        }
      }
    });
  }

  autoExpand();
};

/**
 * A deletion reaching into an emoji or mention pill removes the pill whole. Gboard's delete key
 * after a unicode emoji deletes through the input method: Chromium aims it at the emoji's own
 * text, inside the non-editable element, and deletes nothing (beforeinput
 * deleteContentBackward, target range inside the pill, no input event; WebView 155, Gboard 18.4,
 * API 35, measured 2026-11-04). A deletion spanning whole pills (desktop Backspace) runs
 * natively.
 */
const handleBeforeInput = (e: Event) => {
  const event = e as InputEvent;
  if (!editorRef.value || !event.inputType?.startsWith('delete') || composing) return;
  const root = editorRef.value;
  const ranges = event.getTargetRanges?.() ?? [];
  const pillOf = (node: Node) => {
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    const pill = el?.closest('.editor-emoji, .editor-mention');
    return pill && root.contains(pill) ? pill : null;
  };
  if (!ranges.some((r) => pillOf(r.startContainer) || pillOf(r.endContainer))) return;
  event.preventDefault();
  const lin = linearize(root);
  let start = Infinity;
  let end = -Infinity;
  for (const r of ranges) {
    start = Math.min(start, offsetForPoint(lin, root, r.startContainer, r.startOffset));
    end = Math.max(end, offsetForPoint(lin, root, r.endContainer, r.endOffset));
  }
  // A range inside one pill maps to one of its edges; the pill's whole text goes.
  for (const unit of lin.units) {
    if (unit.kind !== 'atom' || !pillOf(unit.node)) continue;
    if (unit.start < end && start < unit.start + unit.length) {
      start = Math.min(start, unit.start);
      end = Math.max(end, unit.start + unit.length);
    } else if (start === end && (unit.start === start || unit.start + unit.length === start)
      && ranges.some((r) => pillOf(r.startContainer) === unit.node)) {
      start = unit.start;
      end = unit.start + unit.length;
    }
  }
  if (!(start < end)) return;
  const full = plainTextOf(lin);
  applyEditorTextChange(full.slice(0, start) + full.slice(end), start, start);
};

const applyEditorTextChange = (newText: string, selStart: number, selEnd: number) => {
  skipNextWatch.value = true;
  emit('update:modelValue', newText);
  renderContent(newText, true);
  nextTick(() => {
    setSelectionOffsets(selStart, selEnd);
    undoRedo.pushState(newText, selStart);
    autoExpand();
  });
};

const toggleInlineFormat = (kind: InlineFormatKind) => {
  if (!editorRef.value) return;

  // Code renders markers literally; a toggle there only splits the code.
  const selection = editorSelection();
  const inCode = (node: Node | null) => {
    const el = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement;
    return !!el?.closest('.editor-code-wrapper, .editor-codeblock-wrapper');
  };
  if (selection && (inCode(selection.anchorNode) || inCode(selection.focusNode))) return;

  const text = getPlainText();
  const { start, end } = getSelectionOffsets();
  const { text: newText, selectionStart, selectionEnd } = applyInlineFormatToggle(
    text,
    start,
    end,
    kind,
  );
  applyEditorTextChange(newText, selectionStart, selectionEnd);
};

// Keys during a composition are the IME's: Enter commits the conversion, arrows and Tab move
// within the candidates. WebKit sends the committing Enter after compositionend as keyCode 229;
// any other 229 (phone keyboards, IBus, fcitx) is an ordinary key (createImeKeyFilter).
const handleKeyDown = (event: KeyboardEvent) => {
  if (imeKeys.isImeKey(event)) return;
  const historyAction = historyShortcut(event);
  if (historyAction) {
    event.preventDefault();
    const state = historyAction === 'undo' ? undoRedo.undo() : undoRedo.redo();
    if (state) applyUndoState(state);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey) {
    const formatKey = event.key.toLowerCase();
    if (formatKey === 'b') {
      event.preventDefault();
      toggleInlineFormat('bold');
      return;
    }
    if (formatKey === 'i') {
      event.preventDefault();
      toggleInlineFormat('italic');
      return;
    }
  }

  // Mobile means small viewport or touch-only input.
  const isMobile = isMobileViewport.value || isTouchOnly;
  
  // Mobile: Enter inserts a line break; send is a button tap.
  // Desktop: parent handles Enter as send, Shift+Enter as line break.
  if (event.key === 'Enter' && !isImeKeyEvent(event) && isMobile && !event.shiftKey) {
    // Parent may consume it, e.g. while auto-suggest is open.
    emit('keydown', event);
    
    // Unconsumed: insert the line break here.
    if (!event.defaultPrevented) {
      event.preventDefault();

      // The browser's insertLineBreak adds the placeholder <br> a break at the end of the text
      // needs, and drops it again once text follows; a lone trailing <br> is no caret position,
      // so the next character would land before it. Its input event runs handleInput.
      if (editorDocument().execCommand('insertLineBreak')) return;

      const selection = editorSelection();
      if (selection && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        
        const br = document.createElement('br');
        range.insertNode(br);
        
        range.setStartAfter(br);
        range.setEndAfter(br);
        selection.removeAllRanges();
        selection.addRange(range);
        
        handleInput();
      }
    }
    return;
  }
  
  // Some browsers skip the input event when typing after a
  // contenteditable=false pill, so cursor-position-changed is emitted from
  // keydown for mention/emoji trigger chars. nextTick runs after insertion.
  const isTriggerChar = !event.isComposing &&
    (event.key === '@' || event.key === ':' ||
    (event.key.length === 1 && /[a-zA-Z0-9_+-]/.test(event.key)));
  if (isTriggerChar && !event.ctrlKey && !event.metaKey && !event.altKey) {
    nextTick(() => {
      if (!isRendering.value && editorRef.value) {
        const sel = editorSelection();
        if (sel?.rangeCount && editorRef.value.contains(sel.getRangeAt(0).startContainer)) {
          const pos = getCursorPosition();
          emit('cursor-position-changed', pos);
        }
      }
    });
  }
  
  emit('keydown', event);
};

const handleFocus = (event: FocusEvent) => {
  // No composition survives a focus change; a missed compositionend must not hold renders off.
  composing = false;
  imeKeys.reset();
  isFocused.value = true;
  keyboardFocused.value = focusFromNavigationKey();
  emit('focus', event);
};

// Plain-text caret offset when the editor last lost focus: an insert made while focus is
// elsewhere (the emoji picker) lands there.
let blurCaret: number | null = null;

const handleBlur = (event: FocusEvent) => {
  const selection = editorSelection();
  blurCaret = editorRef.value && selection?.rangeCount
    && editorRef.value.contains(selection.getRangeAt(0).startContainer)
    ? getCursorPosition()
    : null;
  isFocused.value = false;
  keyboardFocused.value = false;
  emit('blur', event);
};

const handlePaste = (event: ClipboardEvent) => {
  event.preventDefault();

  // Files in the clipboard are the parent's responsibility.
  const items = event.clipboardData?.items;
  if (items) {
    let hasFiles = false;
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        hasFiles = true;
        break;
      }
    }
    if (hasFiles) {
      emit('paste', event);
      return;
    }
  }

  const text = pastedText(event.clipboardData);
  if (pasteLinkOverSelection(text)) return;

  // Text only: pasted HTML is reduced to text with emoji tokens; renderContent
  // turns the tokens back into emoji.
  insertTextAtCursor(text);
};

/**
 * A URL pasted over selected text links the text to it, `[text](url)`, as Slack and Notion do.
 * False, for an ordinary paste, when nothing is selected, the selection reaches outside the
 * editor or into code, or the paste and selection make no link (utils/maskedLinks).
 */
const pasteLinkOverSelection = (pasted: string): boolean => {
  if (!editorRef.value) return false;
  const selection = editorSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!editorRef.value.contains(range.commonAncestorContainer)) return false;
  const inCode = (node: Node) => {
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    return !!el?.closest('.editor-code-wrapper, .editor-codeblock-wrapper, .editor-link-wrapper');
  };
  if (inCode(range.startContainer) || inCode(range.endContainer)) return false;
  const { start, end } = getSelectionOffsets();
  const full = getPlainText();
  const replacement = linkPasteText(full.slice(start, end), pasted);
  if (replacement === null) return false;
  const caret = start + replacement.length;
  applyEditorTextChange(full.slice(0, start) + replacement + full.slice(end), caret, caret);
  return true;
};

// A double click on an emoji selects it, as one on a word selects the word: the browser's word
// selection passes over a non-editable atom and takes the word beside it.
const handleDoubleClick = (event: MouseEvent) => {
  const target = event.target as Node | null;
  const el = target?.nodeType === Node.ELEMENT_NODE ? (target as Element) : target?.parentElement;
  const atom = el?.closest('.editor-emoji');
  const selection = editorSelection();
  if (!atom || !selection || !editorRef.value?.contains(atom)) return;
  const range = editorDocument().createRange();
  range.selectNode(atom);
  selection.removeAllRanges();
  selection.addRange(range);
};

// Composer text of a selection holding emoji, emoji as their tokens. Null
// when the selection is collapsed, outside the editor, or holds no emoji:
// that copy keeps the browser's default.
const selectedPlainText = (): { text: string; start: number; end: number } | null => {
  if (!editorRef.value) return null;
  const selection = editorSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!editorRef.value.contains(range.commonAncestorContainer)) return null;
  if (!range.cloneContents().querySelector('.editor-emoji')) return null;
  const { start, end } = getSelectionOffsets();
  if (start === end) return null;
  return { text: getPlainText().slice(start, end), start, end };
};

const handleCopy = (event: ClipboardEvent) => {
  const selected = selectedPlainText();
  if (selected) writeTokenTextToClipboard(event, selected.text);
};

const handleCut = (event: ClipboardEvent) => {
  const selected = selectedPlainText();
  if (!selected || !writeTokenTextToClipboard(event, selected.text)) return;
  const full = getPlainText();
  applyEditorTextChange(full.slice(0, selected.start) + full.slice(selected.end), selected.start, selected.start);
};

/**
 * Replaces the text, focuses the editor and puts the caret `text.length - caret` characters
 * before the end of the rendered text: rendering shortens what precedes the caret (a local
 * mention `@user@host` shows as `@user`), never what follows it. The caret is placed in a
 * microtask, before the next keystroke is handled.
 */
const replaceText = (text: string, caret: number) => {
  if (!editorRef.value) return;
  const suffix = Math.max(0, text.length - caret);
  skipNextWatch.value = true;
  emit('update:modelValue', text);
  editorRef.value.focus();
  renderContent(text, true);
  nextTick(() => {
    const rendered = getPlainText();
    const at = Math.max(0, rendered.length - suffix);
    setSelectionOffsets(at, at);
    blurCaret = at;
    undoRedo.pushState(rendered, at);
    autoExpand();
  });
};

/**
 * Inserts `text` where the caret was when the editor last had focus (at the end when it never
 * had one), focuses the editor and puts the caret after the insert.
 */
const insertAtCaret = (text: string, position?: number) => {
  if (!editorRef.value) return;
  const full = getPlainText();
  const focused = editorRef.value.contains(editorDocument().activeElement);
  const at = Math.min(Math.max(position ?? (focused ? getCursorPosition() : blurCaret ?? full.length), 0), full.length);
  const caret = at + text.length;
  blurCaret = caret;
  editorRef.value.focus();
  applyEditorTextChange(full.slice(0, at) + text + full.slice(at), caret, caret);
};

/**
 * Inserts `text` at the text position under a viewport point; as insertAtCaret when the point
 * is outside the editor.
 */
const insertAtPoint = (text: string, clientX: number, clientY: number) => {
  if (!editorRef.value) return;
  const doc = editorDocument() as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  const position = doc.caretPositionFromPoint?.(clientX, clientY);
  if (position) {
    node = position.offsetNode;
    offset = position.offset;
  } else {
    const range = doc.caretRangeFromPoint?.(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  const at = node && editorRef.value.contains(node)
    ? getPlainTextOffsetForPoint(editorRef.value, node, offset)
    : undefined;
  insertAtCaret(text, at);
};

const insertTextAtCursor = (text: string) => {
  if (!editorRef.value) return;
  
  const selection = editorSelection();
  if (
    !selection ||
    selection.rangeCount === 0 ||
    !editorRef.value.contains(selection.getRangeAt(0).commonAncestorContainer)
  ) {
    // Appending a text node preserves emoji, mention and formatting spans;
    // setting textContent would flatten them.
    editorRef.value.appendChild(document.createTextNode(text));
  } else {
    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(document.createTextNode(text));
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  
  const newText = getPlainText();
  emit('update:modelValue', newText);
  
  renderContent(newText);
  
  // Paste and programmatic inserts fire no input event; the height follows here.
  nextTick(() => {
    const cursorPos = getCursorPosition();
    undoRedo.pushState(newText, cursorPos);
    autoExpand();
    // A programmatic selection does not scroll; a caret at the end stays in view past maxHeight.
    if (editorRef.value && cursorPos >= newText.length) editorRef.value.scrollTop = editorRef.value.scrollHeight;
  });
};

const autoExpand = () => {
  if (!editorRef.value) return;
  
  editorRef.value.style.height = 'auto';
  const scrollHeight = editorRef.value.scrollHeight;
  const newHeight = Math.min(Math.max(scrollHeight, props.minHeight), props.maxHeight);
  
  editorRef.value.style.height = newHeight + 'px';
  editorRef.value.style.overflowY = scrollHeight > props.maxHeight ? 'auto' : 'hidden';
};

const focus = () => {
  if (editorRef.value) {
    debug.log('focus() called, editor exists:', !!editorRef.value);
    
    // Blur first for a clean focus state.
    if (editorDocument().activeElement === editorRef.value) {
      debug.log('Editor already focused, blurring first');
      editorRef.value.blur();
    }
    
    editorRef.value.focus();
    
    // Focus can fail silently; retry after a frame.
    requestAnimationFrame(() => {
      if (editorRef.value && editorDocument().activeElement !== editorRef.value) {
        debug.warn('Focus attempt failed, trying again');
        editorRef.value.focus();
      }
      debug.log('After focus(), activeElement:', editorDocument().activeElement === editorRef.value);
      debug.log('Has selection:', !!editorSelection()?.rangeCount);
    });
  } else {
    debug.warn('focus() called but editorRef is null');
  }
};

const clear = () => {
  if (editorRef.value) {
    editorRef.value.innerHTML = '';
    emit('update:modelValue', '');
    undoRedo.clear();
    autoExpand();
  }
};

defineExpose({
  focus,
  clear,
  insertTextAtCursor,
  insertAtCaret,
  insertAtPoint,
  replaceText,
  getCursorPosition,
  setCursorPosition,
  moveCaretToEnd,
  getPlainText,
  renderContent,
  skipNextWatch,
  undo: undoRedo.undo,
  redo: undoRedo.redo,
});

// Emoji data loads lazily; re-render so :shortcode: text and unicode emoji resolve.
watch(unifiedLoaded, (loaded) => {
  if (loaded && editorRef.value && props.modelValue && !composing) {
    const text = getPlainText();
    if (text && (text.includes(':') || hasEmojiSequence(text))) {
      renderContent(text);
    }
  }
});

// A pill of a handle found to name no local account redraws as text.
watch(absentLocalHandleCount, () => {
  const root = editorRef.value;
  if (!root || composing || isRendering.value) return;
  const stale = [...root.querySelectorAll<HTMLElement>('.editor-mention[data-type="mention"]')].some((pill) => {
    const username = pill.getAttribute('data-username');
    return !!username && namesNoLocalAccount(username, pill.getAttribute('data-domain')?.toLowerCase() || undefined);
  });
  if (stale) renderContent(getPlainText());
});

// A pack switch redraws unicode emoji: images under Twemoji, text under System.
watch(isTwemojiPack, () => {
  if (!editorRef.value || composing) return;
  const text = getPlainText();
  if (text && hasEmojiSequence(text)) renderContent(text);
});

// Role cache is per-server; clearing on switch bounds its growth.
watch(() => serverChannelStore.currentServerId, () => {
  roleDisplayCache.clear();
});

watch(() => props.modelValue, (newValue) => {
  if (editorRef.value) {
    if (skipNextWatch.value) {
      debug.log('Skipping watch cycle due to manual cursor control');
      skipNextWatch.value = false;
      return;
    }
    
    const currentText = getPlainText();
    debug.log('RichTextEditor watch triggered:', { 
      newValue: JSON.stringify(newValue), 
      currentText: JSON.stringify(currentText), 
      different: currentText !== newValue 
    });
    if (currentText !== newValue) {
      debug.log('Calling renderContent with:', JSON.stringify(newValue), '(from watch)');
      // Cursor restore stays on: this path covers normal typing.
      renderContent(newValue || '', false);
      autoExpand();
      
      // Clear leftover <br> so the placeholder shows.
      if (!newValue || newValue.trim().length === 0) {
        nextTick(() => {
          if (editorRef.value) {
            const plainText = getPlainText();
            if (plainText.trim().length === 0 && editorRef.value.innerHTML.trim() !== '') {
              editorRef.value.innerHTML = '';
            }
          }
        });
      }
    }
  }
});

let detachTapToCaret: (() => void) | null = null;
onMounted(() => {
  if (editorRef.value && isAndroidUserAgent()) detachTapToCaret = attachTapToCaret(editorRef.value);
});
onBeforeUnmount(() => detachTapToCaret?.());

// The value the editor is created with renders at mount, before anything awaits: a parent
// places the caret from its own mounted hook (the post composer's prefilled mentions), and a
// render after that restores the caret captured before it, at the start of the text.
onMounted(() => {
  if (props.modelValue) {
    if (getPlainText() !== props.modelValue) renderContent(props.modelValue);
    undoRedo.reset(props.modelValue, props.modelValue.length);
  }
  autoExpand();
  void prewarmRoles();
});

// Role names for role mentions, so they render without a resolve round-trip. A pill drawn
// before they load resolves its own name (resolveRoleDisplay).
async function prewarmRoles() {
  const serverId = serverChannelStore.currentServerId;
  if (!serverId) return;
  try {
    const roles = await roleService.getRolesForServer(serverId);
    for (const role of roles) {
      roleDisplayCache.set(role.id, { name: role.name.replace(/^@/, ''), color: roleColor(role.color) });
    }
  } catch { /* non-critical */ }
}
</script>
<style scoped>
.rich-text-editor {
  position: relative;
  min-height: var(--min-height);
  max-height: var(--max-height);
  padding: 11px 12px;
  background: transparent;
  border: none;
  outline: none;
  font-size: 1rem;
  line-height: 1.375;
  font-family: var(--font-family);
  color: var(--text-secondary);
  overflow-wrap: break-word;
  word-wrap: break-word;
  word-break: break-word;
  resize: none;
  overflow-y: auto;
}

/* Generated text is exposed as the field's text after its aria-label (Firefox,
   Chromium); the empty alternative text keeps it visual only. The plain
   declaration is the fallback where `content: <value> / <alt>` does not parse
   (Safari < 17.4, Firefox < 128). */
.rich-text-editor.is-empty::before {
  content: attr(data-placeholder);
  content: attr(data-placeholder) / "";
  color: var(--text-muted);
  pointer-events: none;
  position: absolute;
  top: 11px;
  left: 12px;
}

/* A contenteditable matches :focus-visible on programmatic focus too (channel switch); the
   ring marks focus moved by Tab or F6 only. */
.rich-text-editor:not(.bordered).keyboard-focused {
  outline: 2px solid var(--border-focus);
  outline-offset: -2px;
  border-radius: var(--radius-md, 8px);
}

/* Bordered variant: composer inline mode. */
.rich-text-editor.bordered {
  border: 1px solid var(--border-color);
  border-radius: 8px;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}

.rich-text-editor.bordered:hover {
  border-color: var(--harmony-primary-alpha);
}

.rich-text-editor.bordered.is-focused {
  border-color: var(--harmony-primary);
  box-shadow: 0 0 0 2px var(--harmony-primary-light);
}

.rich-text-editor :deep(.editor-marker) {
  color: var(--text-muted);
  opacity: 0.6;
  font-weight: normal;
}

.rich-text-editor :deep(.editor-bold-wrapper) {
  display: inline;
}

.rich-text-editor :deep(.editor-bold-content) {
  font-weight: bold;
  color: var(--text-primary);
}

.rich-text-editor :deep(.editor-italic-wrapper) {
  display: inline;
}

.rich-text-editor :deep(.editor-italic-content) {
  font-style: italic;
  color: var(--text-primary);
}

.rich-text-editor :deep(.editor-underline-wrapper) {
  display: inline;
}

.rich-text-editor :deep(.editor-underline-content) {
  text-decoration: underline;
  color: var(--text-primary);
}

.rich-text-editor :deep(.editor-strikethrough-wrapper) {
  display: inline;
}

.rich-text-editor :deep(.editor-strikethrough-content) {
  text-decoration: line-through;
  color: var(--text-primary);
}

.rich-text-editor :deep(.editor-code-wrapper) {
  display: inline;
}

.rich-text-editor :deep(.editor-code-content) {
  background: var(--background-tertiary);
  color: var(--text-primary);
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: 0.875em;
  padding: 0.125em 0.25em;
  border-radius: 3px;
  border: 1px solid #202225;
}

.rich-text-editor :deep(.editor-codeblock-wrapper) {
  display: block;
  margin: 6px 0;
  background: var(--background-tertiary);
  border: 1px solid #202225;
  border-radius: 4px;
  overflow: hidden;
}

.rich-text-editor :deep(.editor-codeblock-start),
.rich-text-editor :deep(.editor-codeblock-end) {
  background: var(--background-secondary);
  padding: 4px 8px;
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: 0.75em;
  border-bottom: 1px solid #202225;
}

.rich-text-editor :deep(.editor-codeblock-end) {
  border-bottom: none;
  border-top: 1px solid #202225;
}

/* Dracula background: the token colors below are Dracula's, unreadable on a light theme. */
.rich-text-editor :deep(.editor-codeblock-content) {
  padding: 8px;
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: 0.875em;
  line-height: 1.125rem;
  background: #282a36;
  color: #f8f8f2;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.rich-text-editor :deep(.editor-emoji) {
  display: inline-block;
  vertical-align: text-bottom;
}

.rich-text-editor :deep(.emoji-image) {
  width: 1.375em;
  height: 1.375em;
  margin: 0 0.05em 0 0.1em;
  vertical-align: -0.2em;
  object-fit: contain;
}

/* Its characters are clipped and transparent over the image. The box with its margins is the
   line's height (line-height 1.375) and no more: drawing an emoji leaves the line box, and
   the composer's height, as the characters left them. user-select overrides the global
   `* { user-select: none }`, which a non-editable element is subject to: without it a
   selection over the emoji neither shows it selected nor holds its characters. */
.rich-text-editor :deep(.editor-twemoji) {
  -webkit-user-select: text;
  user-select: text;
  vertical-align: top;
  width: 1.25em;
  height: 1.25em;
  margin: 0.0625em 0.05em;
  overflow: hidden;
  white-space: nowrap;
  line-height: 1.25em;
  color: transparent;
  /* Forced colours (Windows contrast themes) would paint the characters over the image. */
  forced-color-adjust: none;
  background-position: center;
  background-size: contain;
  background-repeat: no-repeat;
}

/* The global ::selection colour would paint the system glyph over the image. */
.rich-text-editor :deep(.editor-twemoji::selection) {
  color: transparent;
}

.rich-text-editor :deep(.editor-emoji.native-emoji) {
  font-size: 1.25em;
  line-height: 1;
  margin: 0 0.05em;
}

.rich-text-editor.single-line {
  overflow-y: hidden;
}

/* Prism token classes emitted by highlightSyntax. */
.rich-text-editor :deep(.token.comment) { color: #6272a4; }
.rich-text-editor :deep(.token.prolog),
.rich-text-editor :deep(.token.doctype),
.rich-text-editor :deep(.token.cdata) { color: #6272a4; }
.rich-text-editor :deep(.token.punctuation) { color: #f8f8f2; }
.rich-text-editor :deep(.token.property),
.rich-text-editor :deep(.token.tag),
.rich-text-editor :deep(.token.constant),
.rich-text-editor :deep(.token.symbol),
.rich-text-editor :deep(.token.deleted) { color: #ff79c6; }
.rich-text-editor :deep(.token.boolean),
.rich-text-editor :deep(.token.number) { color: #bd93f9; }
.rich-text-editor :deep(.token.selector),
.rich-text-editor :deep(.token.attr-name),
.rich-text-editor :deep(.token.string),
.rich-text-editor :deep(.token.char),
.rich-text-editor :deep(.token.builtin),
.rich-text-editor :deep(.token.inserted) { color: #50fa7b; }
.rich-text-editor :deep(.token.operator),
.rich-text-editor :deep(.token.entity),
.rich-text-editor :deep(.token.url),
.rich-text-editor :deep(.language-css .token.string),
.rich-text-editor :deep(.style .token.string),
.rich-text-editor :deep(.token.variable) { color: #f8f8f2; }
.rich-text-editor :deep(.token.atrule),
.rich-text-editor :deep(.token.attr-value),
.rich-text-editor :deep(.token.function),
.rich-text-editor :deep(.token.class-name) { color: #f1fa8c; }
.rich-text-editor :deep(.token.keyword) { color: #8be9fd; }
.rich-text-editor :deep(.token.regex),
.rich-text-editor :deep(.token.important) { color: #ffb86c; }
.rich-text-editor :deep(.token.important),
.rich-text-editor :deep(.token.bold) { font-weight: bold; }
.rich-text-editor :deep(.token.italic) { font-style: italic; }
.rich-text-editor :deep(.token.entity) { cursor: help; }

.rich-text-editor :deep(.editor-mention) {
  color: var(--text-link);
  background-color: color-mix(in srgb, var(--harmony-primary) 15%, transparent);
  border-radius: 3px;
  padding: 0 2px;
  cursor: pointer;
  font-weight: 500;
  user-select: none;
}

.rich-text-editor :deep(.editor-mention:hover) {
  background-color: color-mix(in srgb, var(--harmony-primary) 30%, transparent);
  text-decoration: underline;
}

.rich-text-editor :deep(.editor-role-mention) {
  font-weight: 600;
}

.rich-text-editor :deep(.editor-link-label) {
  color: var(--text-link);
  text-decoration: underline;
}

.rich-text-editor :deep(.editor-link-url) {
  color: var(--text-muted);
}

.rich-text-editor :deep(.editor-blockquote) {
  border-left: 4px solid var(--background-modifier-accent, #4f545c);
  padding-left: 8px;
  margin: 2px 0;
  color: var(--text-secondary);
}

.rich-text-editor :deep(.editor-blockquote-line) {
  display: block;
}

.rich-text-editor :deep(.editor-blockquote-content) {
  color: var(--text-secondary);
}

.rich-text-editor :deep(.editor-greentext) {
  color: #789922;
}
</style>
