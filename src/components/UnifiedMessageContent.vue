<template>
  <div ref="rootRef" class="unified-content" @error.capture="onDriveMediaError">
    <!-- Edit mode: RichTextEditor shows role/user mentions as colored pills -->
    <div v-if="editableMessageId === messageId" class="edit-container">
      <RichTextEditor
        ref="editRichEditorRef"
        class="edit-textarea"
        :model-value="localEditableContent"
        :placeholder="t('message.editMessage')"
        :min-height="44"
        :max-height="200"
        :auto-suggest-active="!!autoSuggest?.state.value.isActive"
        :auto-suggest-selected-id="autoSuggest?.state.value.isActive ? 'suggest-' + autoSuggest.state.value.selectedIndex : undefined"
        @update:model-value="handleRichEditorUpdate"
        @cursor-position-changed="handleEditCursorPositionChanged"
        @keydown="handleKeyDown"
      />
      <!-- Existing attachments as removable thumbnails. Removal affects the
           saved message only, not the text input above. -->
      <div v-if="editableFiles.length > 0" class="edit-attachments">
        <div
          v-for="(file, fileIndex) in editableFiles"
          :key="(file.url || '') + fileIndex"
          class="edit-attachment"
          :title="file.fileName || file.url"
        >
          <img
            v-if="isEditFileImage(file)"
            class="edit-attachment-thumb"
            :src="displayMediaUrl(file)"
            :alt="imageAltText(file)"
          />
          <video
            v-else-if="isEditFileVideo(file)"
            class="edit-attachment-thumb"
            :src="mediaSrc(file)"
            muted
          />
          <div v-else class="edit-attachment-file">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
            </svg>
            <span class="edit-attachment-name">{{ file.fileName || 'file' }}</span>
          </div>
          <button
            type="button"
            class="edit-attachment-remove"
            :title="t('messageA11y.upload.remove', { name: file.fileName || '' })"
            :aria-label="t('messageA11y.upload.remove', { name: file.fileName || '' })"
            @click.stop="removeEditFile(fileIndex)"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"/>
              <line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>
      </div>
      <!-- Phone keyboards have no Escape and their Enter is a line break: the edit saves
           and cancels by its buttons, as the composer sends by its button. -->
      <div v-if="isMobileEdit" class="edit-actions edit-actions--buttons">
        <button
          type="button"
          class="edit-button edit-button--cancel"
          data-testid="edit-cancel"
          @click="handleCancelEdit"
        >{{ t('common.cancel') }}</button>
        <button
          type="button"
          class="edit-button edit-button--save"
          data-testid="edit-save"
          @click="handleSaveEdit"
        >{{ t('common.save') }}</button>
      </div>
      <div v-else class="edit-actions">
        <i18n-t keypath="message.editHint" scope="global" tag="span" class="edit-hint">
          <template #cancel>
            <button type="button" class="edit-action" data-testid="edit-cancel" @click="handleCancelEdit">{{ t('message.cancel') }}</button>
          </template>
          <template #save>
            <button type="button" class="edit-action" data-testid="edit-save" @click="handleSaveEdit">{{ t('message.save') }}</button>
          </template>
        </i18n-t>
      </div>
      <AutoSuggest
        v-if="autoSuggest"
        :isVisible="autoSuggest.state.value.isActive"
        :suggestions="autoSuggest.suggestions.value"
        :position="autoSuggest.state.value.position"
        :selectedIndex="autoSuggest.state.value.selectedIndex"
        :headerText="autoSuggest.headerText.value"
        @select="handleSuggestionSelect"
      />
    </div>
    
    <!-- Display mode -->
    <div
      v-else
      class="content-display"
      :class="{ 'system-message-content': isSystem }"
      @click="onContentClick"
      @keydown="onTextKeydown"
      @pointerover="onEmojiPointerOver"
      @pointerout="onEmojiPointerOut"
    >
      <!--
        Unverified-author badge. Shown only for messages that were encrypted,
        decrypted successfully, but whose sender signature could not be
        verified (legacy v1 message, or sender has no signing key on file).
        User-visible signal of Megolm v2 sender binding.
      -->
      <span
        v-if="decrypted && senderVerified === false"
        class="unverified-author-badge"
        :title="t('messageA11y.encrypted.unverifiedHint')"
      >{{ t('messageA11y.encrypted.unverified') }}</span>
      <span
        v-if="decrypted && replayed"
        class="unverified-author-badge replayed-badge"
        data-testid="message-replayed"
        :title="t('messageA11y.encrypted.replayedHint')"
      >{{ t('messageA11y.encrypted.replayed') }}</span>
      <!-- Parts render in groups: a quote holding a link, mention or emoji is one blockquote
           around its text pieces and parts (utils/inlineMarkdownRuns); every other group is
           its parts alone. -->
      <template v-for="group in renderGroups" :key="group.key">
      <InlineMarks :marks="group.marks">
      <template v-for="{ part, partIndex, piece } in group.items" :key="`${partIndex}-${piece ?? ''}`">
        <!-- Grouped image/video mosaic (Discord-style) -->
        <MessageMediaGallery
          v-if="part && typeof part === 'object' && part.type === 'media_gallery'"
          :parts="(part as any).parts"
          :message-id="messageId"
          :image-loaded="imageLoadedState"
          :can-remove="canEditAttachments"
          @open-lightbox="openMedia"
          @image-loaded="handleImageLoad"
          @remove-attachment="requestRemoveAttachment"
        />
        <p
          v-if="part && typeof part === 'object' && part.type === 'media_hidden'"
          class="media-hidden-notice"
          data-testid="media-hidden"
        >
          <Icon name="eye-off" :size="16" aria-hidden="true" />
          <span>{{ t('instanceServer.media.hiddenNotice', { instance: instanceDomain }, (part as any).count) }}</span>
        </p>
        <!-- Text content with markdown-style formatting and code blocks -->
        <template 
          v-if="part && typeof part === 'object' && part.type === 'text'"
        >
          <!-- Encrypted glyphs -->
          <template v-if="encrypted && !decrypted">
            <!-- Signature does not verify against the sender's key: not decrypted, not
                 retryable, set apart from a message waiting for its key. -->
            <span
              v-if="decryptionError === 'forged'"
              class="encrypted-no-decrypt encrypted-forged"
              data-testid="message-forged"
              :title="t('messageA11y.encrypted.forgedHint')"
            >
              <Icon name="alert-triangle" :size="14" class="forged-icon" aria-hidden="true" />
              <span>{{ t('messageA11y.encrypted.forged') }}</span>
            </span>
            <!-- Permanently unrecoverable: encrypted with a key that no longer
                 exists. No click-to-decrypt - retrying would never succeed. -->
            <span
              v-else-if="unrecoverable"
              class="encrypted-no-decrypt encrypted-unrecoverable encrypted-glyphs"
              :title="t('messageA11y.encrypted.lostHint')"
            >
              <span class="sr-only">{{ t('messageA11y.encrypted.lost') }}</span>
              <Icon name="lock" :size="12" class="unrecoverable-lock" aria-hidden="true" />
              <EncryptedGlyphPreview
                :content="part.text || 'encrypted'"
                :message-id="messageId"
                lost
              />
            </span>
            <!-- Clickable version (user has encryption set up) -->
            <button
              v-else-if="canDecrypt"
              type="button"
              class="encrypted-click-target encrypted-glyphs"
              :aria-busy="decrypting ? 'true' : undefined"
              @click="handleDecryptClick"
              :title="decrypting ? t('messageA11y.encrypted.decryptingTitle') : t('messageA11y.encrypted.clickToDecrypt')"
            >
              <span class="sr-only">{{ decrypting ? t('messageA11y.encrypted.decrypting') : t('messageA11y.encrypted.decrypt') }}</span>
              <span v-if="decrypting" class="decrypt-loading" aria-hidden="true">
                <Icon name="spinner" :size="20" class="decrypt-spinner" />
              </span>
              <EncryptedGlyphPreview
                :content="part.text || 'encrypted'"
                :message-id="messageId"
                :decrypting="decrypting"
              />
            </button>
            <!-- Non-clickable version (user doesn't have encryption) -->
            <span v-else class="encrypted-no-decrypt encrypted-glyphs">
              <span class="sr-only">{{ t('messageA11y.encrypted.locked') }}</span>
              <EncryptedGlyphPreview
                :content="part.text || 'encrypted'"
                :message-id="messageId"
              />
            </span>
          </template>
          <!-- Normal text -->
          <template v-else v-for="(segment, segmentIndex) in textSegmentsAt(partIndex, part.text, piece)" :key="`${partIndex}-${segmentIndex}`">
            <span 
              v-if="segment.type === 'text'" 
              class="text-content"
              v-html="segment.content"
            ></span>
            <CodeBlock 
              v-else-if="segment.type === 'codeblock'"
              :code="segment.code!"
              :language="segment.language!"
            />
          </template>
        </template>
        
        <!-- User mentions (display name with @ prefix) -->
        <InlineMarks
          v-else-if="part && typeof part === 'object' && part.type === 'mention'"
          :marks="marksAt(partIndex)"
        ><button
          type="button"
          class="mention"
          :class="{ 'bridged-mention': isBridgedMention(part), 'federated-mention': !!mentionSuffix(part) }"
          @click="handleMentionClick(part, $event)"
          :title="getMentionTooltip(part)"
        >
          <template v-if="bridgedMentionPlatform(part)"><span class="mention-at">@</span>{{ bridgedMentionName(part, bridgedMentionPlatform(part)!) }}<BridgeSourceBadge :source="bridgedMentionPlatform(part)!" /></template>
          <template v-else-if="readsAsMassMention(part)"><span class="mention-at">@</span>{{ part.username }}<span v-if="massMentionHost(part)" class="mention-domain">@{{ massMentionHost(part) }}</span></template>
          <template v-else>
            <span class="mention-at">@</span>
            <template v-if="part.userId">
              <DisplayName :userId="part.userId" :fallback="part.username" :truncate="false" />
            </template>
            <template v-else>{{ part.username }}</template>
            <span
              v-if="mentionSuffix(part)"
              class="mention-domain"
            >@{{ mentionSuffix(part) }}</span>
          </template>
        </button></InlineMarks>

        <!-- Role mentions -->
        <InlineMarks
          v-else-if="part && typeof part === 'object' && part.type === 'role_mention'"
          :marks="marksAt(partIndex)"
        ><button
          type="button"
          class="mention role-mention"
          :style="roleMentionStyle(part)"
          :aria-label="t('mentionLabels.rolePill', { name: roleMentionName(part) })"
          :title="t('mentionLabels.rolePill', { name: roleMentionName(part) })"
          aria-haspopup="dialog"
          :aria-expanded="openRoleCard?.part === part"
          @click="toggleRoleCard(part, $event)"
        >@{{ roleMentionName(part) }}</button></InlineMarks>
        
        <!-- Hashtags -->
        <InlineMarks
          v-else-if="part && typeof part === 'object' && part.type === 'hashtag'"
          :marks="marksAt(partIndex)"
        ><button
          type="button"
          class="hashtag"
          @click="handleHashtagClick(part.name, $event)"
          :title="`Used ${part.count || 0} times`"
        >#{{ part.name }}</button></InlineMarks>

        <!-- Channel references (server chat, Discord-style) -->
        <InlineMarks
          v-else-if="part && typeof part === 'object' && part.type === 'channel_mention'"
          :marks="marksAt(partIndex)"
        ><a
          class="mention channel-mention"
          :href="channelMentionHref(part)"
          :title="`Go to #${part.name}`"
          @click.prevent="handleChannelMentionClick(part, $event)"
        >#{{ part.name }}</a></InlineMarks>
        
        <!-- Custom emojis -->
        <InlineMarks
          v-else-if="part && typeof part === 'object' && part.type === 'emoji'"
          :marks="marksAt(partIndex)"
        ><img
          class="emoji-icon"
          :class="{ 'single': isSingleEmoji }"
          :src="getEmojiUrl(part.emoji.url, 96)"
          :alt="`:${part.emoji?.name || '?'}:`"
          :title="`:${part.emoji?.name}:`"
          :data-emoji-token="emojiPartToken(part.emoji)"
          draggable="false"
          :ref="(el) => bindEmojiPart(el, part.emoji)"
          @error="handleEmojiLoadError"
        /></InlineMarks>
        
        <!-- URLs (with special handling for images and videos) -->
        <template v-else-if="part && typeof part === 'object' && part.type === 'url'">
          <!-- A link to a channel, thread or message the viewer can read. -->
          <InlineMarks
            v-if="chatLink(part)"
            :marks="marksAt(partIndex)"
          ><a
            class="mention channel-mention chat-link"
            data-testid="chat-link"
            :href="chatLink(part)!.target.path"
            :title="chatLink(part)!.title"
            @click.prevent="openChatLink(chatLink(part)!, $event)"
          ><template v-if="chatLink(part)!.channelName">#{{ chatLink(part)!.channelName }}</template
          ><template v-if="chatLink(part)!.channelName && chatLink(part)!.threadName"> › </template
          ><span v-if="chatLink(part)!.threadName" class="chat-link-thread">{{ chatLink(part)!.threadName }}</span></a></InlineMarks>
          <!-- A masked link to media shows its label above the media. -->
          <InlineMarks
            v-else-if="shownLinkLabel(part) && showsPreview(part) && (isImageUrl(part.url) || isVideoUrl(part.url) || isAudioUrl(part.url)) && sanitizeUrl(shownUrl(part.url))"
            :marks="marksAt(partIndex)"
          ><a
            :href="sanitizeUrl(shownUrl(part.url))"
            target="_blank"
            rel="noopener noreferrer"
            class="url-link url-link--masked masked-link"
            dir="auto"
            :title="shownUrl(part.url)"
            :data-href="shownUrl(part.url)"
          >{{ shownLinkLabel(part) }}</a></InlineMarks>
          <!-- Image URLs -->
          <template v-if="chatLink(part)"></template>
          <div
            v-else-if="isImageUrl(part.url) && showsPreview(part)"
            class="media-container image-container"
          >
            <div class="media-frame" :class="{ 'media-spoiler': isCoveredLink(partIndex) }">
              <div v-if="!imageLoadedState[part.url]" class="media-skeleton image-skeleton"></div>
              <img
                :src="displayMediaUrl(part.url)"
                :alt="t('messageA11y.image.noDescription')"
                :aria-hidden="isCoveredLink(partIndex) ? 'true' : undefined"
                @load="handleImageLoad(part.url)"
                @error="onAttachmentMediaError(part.url)"
                @click="openMedia(chatMediaKey(part))"
                v-show="imageLoadedState[part.url]"
                draggable="false"
                class="content-image"
              />
              <button
                v-if="!isCoveredLink(partIndex)"
                type="button"
                class="media-open"
                :aria-label="t('messageA11y.image.open')"
                @click.stop="openMedia(chatMediaKey(part))"
              ></button>
              <button
                v-if="isCoveredLink(partIndex)"
                type="button"
                class="media-spoiler-cover"
                :aria-label="t('message.spoiler.reveal')"
                @click.stop="revealLinkSpoiler(partIndex, $event)"
              >{{ t('message.spoiler.label') }}</button>
            </div>
          </div>

          <!-- Video URLs -->
          <div 
            v-else-if="isVideoUrl(part.url) && showsPreview(part)" 
            class="media-container video-container"
            :ref="el => bindVideoContainer(partIndex, el)"
          >
            <div class="media-frame" :class="{ 'media-spoiler': isCoveredLink(partIndex) }">
              <video
                :src="part.url"
                :controls="nativeVideoControls"
                class="content-video"
                preload="metadata"
                :aria-hidden="isCoveredLink(partIndex) ? 'true' : undefined"
                :tabindex="isCoveredLink(partIndex) ? -1 : undefined"
                @play="handleVideoPlay"
                @error="onAttachmentMediaError(part.url)"
              ></video>
              <VideoControls v-if="!nativeVideoControls && !isCoveredLink(partIndex)" expandable @expand="openMedia(chatMediaKey(part), $event)" />
              <button
                v-if="isCoveredLink(partIndex)"
                type="button"
                class="media-spoiler-cover"
                :aria-label="t('message.spoiler.reveal')"
                @click.stop="revealLinkSpoiler(partIndex, $event)"
              >{{ t('message.spoiler.label') }}</button>
              <button
                v-if="floatingVideos.canPopOut(partIndex)"
                type="button"
                class="floating-video-popout"
                :title="t('embeds.popOut')"
                :aria-label="t('embeds.popOut')"
                @click.stop="floatingVideos.popOut(partIndex)"
              >
                <Icon name="picture-in-picture" :size="16" />
              </button>
            </div>
          </div>

          <!-- Audio URLs -->
          <div 
            v-else-if="isAudioUrl(part.url) && showsPreview(part)" 
            class="media-container audio-container"
          >
            <audio
              :src="part.url"
              controls
              preload="metadata"
              class="content-audio"
              @error="onAttachmentMediaError(part.url)"
            ></audio>
          </div>

          <!-- A Drive link that is the whole message shows as its file alone. -->
          <template v-else-if="part === soleDriveLink"></template>

          <!-- Regular URL links -->
          <!-- sanitizeUrl rejects javascript:/data:/etc. and returns "". When empty,
               render as inert text (no <a>) so dangerous URLs can't execute on click.
               A GIF link that is the whole message is out of sight until focused; screen
               readers still read it. -->
          <!-- A masked link shows its label (utils/maskedLinks), the destination on hover and
               keyboard focus. -->
          <InlineMarks
            v-else-if="sanitizeUrl(shownUrl(part.url))"
            :marks="marksAt(partIndex)"
          ><a
            :href="sanitizeUrl(shownUrl(part.url))"
            target="_blank"
            rel="noopener noreferrer"
            class="url-link"
            :class="{ 'sr-only-focusable': part === soleGifLink, 'url-link--masked': !!shownLinkLabel(part), 'masked-link': isMaskedUrlPart(part) }"
            :dir="shownLinkLabel(part) ? 'auto' : undefined"
            :title="shownLinkLabel(part) ? shownUrl(part.url) : undefined"
            :data-href="shownLinkLabel(part) ? shownUrl(part.url) : undefined"
          >{{ shownLinkLabel(part) ?? shownUrl(part.url) }}</a></InlineMarks>
          <InlineMarks v-else :marks="marksAt(partIndex)"><span
            class="url-link url-link--unsafe"
          >{{ part.url }}</span></InlineMarks>
          <!-- Media-only embeds (GIF pages: tenor / giphy / klipy). The
               resolved image is the content; render as a direct image URL,
               without link-preview card chrome. -->
          <div
            v-if="embedMedia(part)?.kind === 'image'"
            class="media-container image-container"
          >
            <div class="media-frame" :class="{ 'media-spoiler': isCoveredLink(partIndex) }">
              <div v-if="!imageLoadedState[embedMedia(part)!.url]" class="media-skeleton image-skeleton"></div>
              <img
                :src="embedMedia(part)!.url"
                :alt="t('messageA11y.image.gif')"
                :aria-hidden="isCoveredLink(partIndex) ? 'true' : undefined"
                @load="handleImageLoad(embedMedia(part)!.url)"
                @error="onEmbedMediaError(embedMedia(part)!.url)"
                @click="openMedia(embedMedia(part)!.url)"
                v-show="imageLoadedState[embedMedia(part)!.url]"
                draggable="false"
                class="content-image"
              />
              <button
                v-if="!isCoveredLink(partIndex)"
                type="button"
                class="media-open"
                :aria-label="t('messageA11y.image.open')"
                @click.stop="openMedia(embedMedia(part)!.url)"
              ></button>
              <button
                v-if="isCoveredLink(partIndex)"
                type="button"
                class="media-spoiler-cover"
                :aria-label="t('message.spoiler.reveal')"
                @click.stop="revealLinkSpoiler(partIndex, $event)"
              >{{ t('message.spoiler.label') }}</button>
            </div>
          </div>
          <div
            v-else-if="embedMedia(part)?.kind === 'video'"
            class="media-container video-container"
          >
            <div class="media-frame" :class="{ 'media-spoiler': isCoveredLink(partIndex) }">
              <video
                :src="embedMedia(part)!.url"
                controls
                loop
                muted
                autoplay
                playsinline
                class="content-video"
                preload="metadata"
                :aria-hidden="isCoveredLink(partIndex) ? 'true' : undefined"
                :tabindex="isCoveredLink(partIndex) ? -1 : undefined"
                @error="onEmbedMediaError(embedMedia(part)!.url)"
              ></video>
              <button
                v-if="isCoveredLink(partIndex)"
                type="button"
                class="media-spoiler-cover"
                :aria-label="t('message.spoiler.reveal')"
                @click.stop="revealLinkSpoiler(partIndex, $event)"
              >{{ t('message.spoiler.label') }}</button>
            </div>
          </div>
          <div
            v-else-if="embedMedia(part)?.kind === 'clip'"
            class="media-container video-container"
          >
            <div class="media-frame" :class="{ 'media-spoiler': isCoveredLink(partIndex) }">
              <video
                :src="embedMedia(part)!.url"
                :controls="nativeVideoControls"
                playsinline
                class="content-video"
                preload="metadata"
                :aria-hidden="isCoveredLink(partIndex) ? 'true' : undefined"
                :tabindex="isCoveredLink(partIndex) ? -1 : undefined"
              ></video>
              <VideoControls v-if="!nativeVideoControls && !isCoveredLink(partIndex)" expandable @expand="openMedia(embedMedia(part)!.url, $event)" />
              <button
                v-if="isCoveredLink(partIndex)"
                type="button"
                class="media-spoiler-cover"
                :aria-label="t('message.spoiler.reveal')"
                @click.stop="revealLinkSpoiler(partIndex, $event)"
              >{{ t('message.spoiler.label') }}</button>
            </div>
          </div>
          <!-- A link inside a covered spoiler shows its preview card once revealed. -->
          <ProviderEmbedSwitch
            v-else-if="resolveEmbedPayload(part) && !isImageUrl(part.url) && !isVideoUrl(part.url) && !isAudioUrl(part.url) && !isCoveredLink(partIndex)"
            :payload="resolveEmbedPayload(part)!"
            :message-id="messageId"
            :masked="isMaskedUrlPart(part)"
            :key="`${messageId}-embed-${part.embedId || part.url}`"
            @embed-loaded="handleEmbedLoad"
          />
        </template>
        
        <template v-else-if="part && typeof part === 'object' && part.type === 'embed'">
          <ProviderEmbedSwitch
            v-if="resolveEmbedPayload(part)"
            :payload="resolveEmbedPayload(part)!"
            :message-id="messageId"
            :masked="maskedUrls.has(part.url)"
            :key="`${messageId}-embed-${part.previewId || part.url}`"
            @embed-loaded="handleEmbedLoad"
          />
        </template>
        
        <!-- A Drive file that expired or was deleted. -->
        <DriveGoneFile
          v-else-if="part && typeof part === 'object' && part.type === 'file' && mediaPartGone(part)"
          :reason="mediaPartGone(part)!"
          :name="part.fileName"
          :file-type="part.fileType"
        />

        <!-- Image files -->
        <div 
          v-else-if="part && typeof part === 'object' && part.type === 'file' && part.fileType === 'image'" 
          class="media-container image-container"
          :class="{ 'sticker-container': isStickerMedia(part.url), 'ai-emoji-container': isAiEmojiMedia(part.url) }"
          @mouseenter="hoveredImageUrl = part.url"
          @mouseleave="hoveredImageUrl = null"
        >
          <div class="media-frame" :class="{ 'media-spoiler': isHiddenSpoiler(part) }">
            <AttachmentRemoveButton
              v-if="canEditAttachments && !isAnimatedImage(part.url) && !isStickerMedia(part.url)"
              @click="requestRemoveAttachment(part.url)"
            />
            <div v-if="!imageLoadedState[mediaLoadKey(part)]" class="media-skeleton image-skeleton"></div>
            <!-- A covered spoiler is out of the accessibility tree until revealed. -->
            <img
              :src="displayMediaUrl(part)"
              :alt="imageAltText(part)"
              :aria-hidden="isHiddenSpoiler(part) ? 'true' : undefined"
              @load="handleImageLoad(mediaLoadKey(part))"
              @error="onAttachmentMediaError(part.url, part, 'thumbnail')"
              @click="!isStickerMedia(part.url) && openMedia(chatMediaKey(part))"
              v-show="imageLoadedState[mediaLoadKey(part)]"
              draggable="false"
              class="content-image"
              :class="{ 'sticker-image': isStickerMedia(part.url), 'ai-emoji-image': isAiEmojiMedia(part.url) }"
            />
            <button
              v-if="!isStickerMedia(part.url) && !isAiEmojiMedia(part.url) && !isHiddenSpoiler(part)"
              type="button"
              class="media-open"
              :aria-label="t('messageA11y.image.open')"
              @click.stop="openMedia(chatMediaKey(part))"
            ></button>
            <button
              v-if="isHiddenSpoiler(part)"
              type="button"
              class="media-spoiler-cover"
              :aria-label="t('message.spoiler.reveal')"
              @click.stop="revealMediaSpoiler(part, $event)"
            >{{ t('message.spoiler.label') }}</button>
            <MediaUploadProgress v-if="hasUpload(part)" :path="part.path!" />
            <!-- GIF/sticker Favorite Button (AI emoji are treated as plain emoji: no favorite) -->
            <button
              type="button"
              v-if="(isAnimatedImage(part.url) || isStickerMedia(part.url)) && !isAiEmojiMedia(part.url) && !isPrivateMediaPart(part)"
              class="gif-favorite-button"
              :class="{ 'favorited': isGifFavorited(part.url), 'visible': hoveredImageUrl === part.url || isGifFavorited(part.url) }"
              @click.stop="toggleGifFavorite(part.url)"
              :title="isGifFavorited(part.url) ? t('gif.removeFromFavorites') : t('gif.addToFavorites')"
              :aria-label="isGifFavorited(part.url) ? t('gif.removeFromFavorites') : t('gif.addToFavorites')"
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path v-if="isGifFavorited(part.url)" d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>
                <path v-else d="M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z"/>
              </svg>
            </button>
            <!-- KLIPY attribution watermark (optional; only on Klipy media, on hover; never on AI emoji) -->
            <a
              v-if="showKlipyWatermark && isKlipyMedia(part.url) && !isAiEmojiMedia(part.url)"
              class="klipy-watermark"
              :class="{ 'visible': hoveredImageUrl === part.url }"
              :href="klipyWatermarkHref(part.url)"
              target="_blank"
              rel="noopener noreferrer nofollow"
              @click.stop="activateStoppedLink"
              :title="t('gif.viaKlipy')"
            >
              <img
                :src="klipyWatermarkLogoUrl"
                alt="KLIPY"
                class="klipy-watermark-logo"
                width="51"
                height="14"
              />
            </a>
          </div>
        </div>

        <!-- Video files -->
        <div 
          v-else-if="part && typeof part === 'object' && part.type === 'file' && part.fileType === 'video'" 
          class="media-container video-container"
          :ref="el => bindVideoContainer(partIndex, el)"
          @mouseenter="hoveredImageUrl = part.url"
          @mouseleave="hoveredImageUrl = null"
        >
          <div class="media-frame" :class="{ 'media-spoiler': isHiddenSpoiler(part) }">
            <AttachmentRemoveButton
              v-if="canEditAttachments && !isKlipyMedia(part.url)"
              @click="requestRemoveAttachment(part.url)"
            />
            <video
              :src="namedMediaSrc(part)"
              :controls="nativeVideoControls"
              class="content-video"
              preload="metadata"
              :aria-label="part.altText || undefined"
              :aria-hidden="isHiddenSpoiler(part) ? 'true' : undefined"
              :tabindex="isHiddenSpoiler(part) ? -1 : undefined"
              @play="handleVideoPlay"
              @error="onAttachmentMediaError(part.url, part)"
            ></video>
            <VideoControls
              v-if="!nativeVideoControls && !isHiddenSpoiler(part)"
              :label="part.altText || part.fileName || undefined"
              expandable
              @expand="openMedia(chatMediaKey(part), $event)"
            />
            <button
              v-if="isHiddenSpoiler(part)"
              type="button"
              class="media-spoiler-cover"
              :aria-label="t('message.spoiler.reveal')"
              @click.stop="revealMediaSpoiler(part, $event)"
            >{{ t('message.spoiler.label') }}</button>
            <button
              v-if="floatingVideos.canPopOut(partIndex)"
              type="button"
              class="floating-video-popout"
              :class="{ 'floating-video-popout--inset': canEditAttachments || isKlipyMedia(part.url) }"
              :title="t('embeds.popOut')"
              :aria-label="t('embeds.popOut')"
              @click.stop="floatingVideos.popOut(partIndex)"
            >
              <Icon name="picture-in-picture" :size="16" />
            </button>
            <MediaUploadProgress v-if="hasUpload(part)" :path="part.path!" />
            <!-- Clip favorite button (Klipy clips only) -->
            <button
              type="button"
              v-if="isKlipyMedia(part.url)"
              class="gif-favorite-button"
              :class="{ 'favorited': isGifFavorited(part.url), 'visible': hoveredImageUrl === part.url || isGifFavorited(part.url) }"
              @click.stop="toggleGifFavorite(part.url)"
              :title="isGifFavorited(part.url) ? t('gif.removeFromFavorites') : t('gif.addToFavorites')"
              :aria-label="isGifFavorited(part.url) ? t('gif.removeFromFavorites') : t('gif.addToFavorites')"
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path v-if="isGifFavorited(part.url)" d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>
                <path v-else d="M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z"/>
              </svg>
            </button>
            <a
              v-if="showKlipyWatermark && isKlipyMedia(part.url)"
              class="klipy-watermark"
              :class="{ 'visible': hoveredImageUrl === part.url }"
              :href="klipyWatermarkHref(part.url)"
              target="_blank"
              rel="noopener noreferrer nofollow"
              @click.stop="activateStoppedLink"
              :title="t('gif.viaKlipy')"
            >
              <img
                :src="klipyWatermarkLogoUrl"
                alt="KLIPY"
                class="klipy-watermark-logo"
                width="51"
                height="14"
              />
            </a>
          </div>
        </div>
        
        <!-- Audio files (voice messages + regular audio) -->
        <div
          v-else-if="part && typeof part === 'object' && part.type === 'file' && part.fileType === 'audio'"
          class="media-container audio-container"
        >
          <AttachmentRemoveButton
            v-if="canEditAttachments"
            @click="requestRemoveAttachment(part.url)"
          />
          <VoiceMessagePlayer
            v-if="metadata?.voice_message"
            :src="mediaSrc(part)"
            :duration="metadata.voice_message.duration || 0"
            :waveform="metadata.voice_message.waveform || []"
          />
          <template v-else>
            <div v-if="part.fileName" class="audio-filename">
              {{ part.fileName }}
            </div>
            <audio
              :src="namedMediaSrc(part)"
              controls
              preload="metadata"
              class="content-audio"
            ></audio>
          </template>
          <MediaUploadProgress v-if="hasUpload(part)" :path="part.path!" inline />
        </div>
        
        <!-- Other file attachments -->
        <div 
          v-else-if="part && typeof part === 'object' && part.type === 'file' && !['image', 'video'].includes(part.fileType)"
          class="file-attachment"
        >
          <AttachmentRemoveButton
            v-if="canEditAttachments"
            @click="requestRemoveAttachment(part.url)"
          />
          <Icon name="file" :size="20" class="file-icon" />
          <a
            v-if="sanitizeUrl(mediaSrc(part) || '')"
            :href="fileDownloadHref(part)"
            rel="noopener noreferrer"
            class="file-name"
            data-testid="file-attachment-link"
            @click.prevent="downloadFilePart(part)"
          >
            {{ mediaPartFileName(part) }}
          </a>
          <span v-else class="file-name file-name--unsafe">
            {{ mediaPartFileName(part) }}
          </span>
          <MediaUploadProgress v-if="hasUpload(part)" :path="part.path!" inline />
        </div>
        
        <!-- System messages (join/leave announcements) -->
        <span 
          v-else-if="part && typeof part === 'object' && part.type === 'system'"
          class="system-message-text"
        >
          <template v-if="part.event_type === 'join'">
            <i18n-t keypath="systemEvents.legacyJoin" scope="global">
              <template #name>
                <button
                  type="button"
                  class="system-username"
                  @click="$emit('show-user-profile', part.user.id, $event)"
                ><DisplayName :userId="part.user.id" :fallback="part.user.display_name || part.user.username" /></button>
              </template>
            </i18n-t>
            <template v-if="part.initiated_by">
              {{ ' ' }}<i18n-t keypath="systemEvents.legacyInvitedBy" scope="global">
                <template #name>
                  <button
                    type="button"
                    class="system-username"
                    @click="$emit('show-user-profile', part.initiated_by.id, $event)"
                  ><DisplayName :userId="part.initiated_by.id" :fallback="part.initiated_by.display_name || part.initiated_by.username" /></button>
                </template>
              </i18n-t>
            </template>
          </template>
          <template v-else-if="part.event_type === 'leave'">
            <i18n-t keypath="systemEvents.legacyLeave" scope="global">
              <template #name>
                <button
                  type="button"
                  class="system-username"
                  @click="$emit('show-user-profile', part.user.id, $event)"
                ><DisplayName :userId="part.user.id" :fallback="part.user.display_name || part.user.username" /></button>
              </template>
            </i18n-t>
          </template>
          <template v-else>
            <button
              type="button"
              class="system-username"
              @click="$emit('show-user-profile', part.user.id, $event)"
            ><DisplayName :userId="part.user.id" :fallback="part.user.display_name || part.user.username" /></button> {{ part.event_type }}
          </template>
        </span>

        <PollCard
          v-else-if="part && typeof part === 'object' && part.type === 'poll'"
          :poll="part"
          :message-id="messageId"
        />

        <RoleMenuCard
          v-else-if="part && typeof part === 'object' && part.type === 'role_menu' && roleMenu"
          :menu="roleMenu"
        />

        <BotCard
          v-else-if="part && typeof part === 'object' && part.type === 'card'"
          :card="part"
          @show-user-profile="(id, event) => $emit('show-user-profile', id, event)"
        />

        <StickerView
          v-else-if="part && typeof part === 'object' && part.type === 'sticker'"
          :sticker="part"
        />
      </template>
      </InlineMarks>
      </template>
    </div>

    <ConfirmationModal
      v-if="removeAttachmentConfirmMounted"
      :show="showRemoveAttachmentConfirm"
      :title="t('confirmation.areYouSure')"
      :message="t('message.removeAttachmentConfirm')"
      :confirm-button-text="t('activitypub.removeAttachment')"
      @close="cancelRemoveAttachment"
      @confirm="confirmRemoveAttachment"
    />
    <RoleMentionCard
      v-if="openRoleCard"
      :role-id="openRoleCard.part.roleId"
      :role-name="roleMentionName(openRoleCard.part)"
      :role-color="openRoleCard.part.roleColor"
      :anchor="openRoleCard.anchor"
      @close="closeRoleCard"
    />
  </div>
</template>

<script lang="ts">
import { defineComponent, watch, ref, nextTick, reactive, onMounted, onUpdated, onUnmounted, computed, shallowRef, effectScope, type EffectScope } from 'vue';
import type { PropType } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DecryptionErrorKind, EmbedPayload, MessagePart, FileContent } from '@/types';
import { coalesceInlineContentForMarkdown, extractFileParts } from '@/utils/messageContentUtils';
import { withUnmatchedMentionsAsText } from '@/utils/unmatchedMentions';
import AutoSuggest from '@/components/AutoSuggest.vue';
import DisplayName from '@/components/DisplayName.vue';
import CodeBlock from '@/components/common/CodeBlock.vue';
import RichTextEditor from '@/components/RichTextEditor.vue';
import VoiceMessagePlayer from '@/components/VoiceMessagePlayer.vue';
import type { SuggestionItem } from '@/components/AutoSuggest.vue';
import { useAutoSuggest } from '@/composables/useAutoSuggest';
import { useFloatingVideo, useFloatingVideoRefs } from '@/composables/useFloatingVideo';
import { userDataService } from '@/services/userDataService';
import { useUserData } from '@/composables/useUserData';
import { mentionDisplayDomain } from '@/utils/mentionGrammar';
import { getEmojiUrl } from '@/utils/emojiUtils';
import { emojiInfoTargetFromElement, emojiInfoTargetFromPart, type EmojiInfoTarget, type EmojiResolver } from '@/utils/emojiInfoTarget';
import { hoverEmojiInfo, leaveEmojiInfo, openEmojiInfo } from '@/composables/useEmojiInfo';
import { discordEmojiPartText } from '@/utils/discordEmoji';
import EncryptedGlyphPreview from '@/components/encryption/EncryptedGlyphPreview.vue';
import ProviderEmbedSwitch from '@/components/embeds/ProviderEmbedSwitch.vue';
import MessageMediaGallery from '@/components/common/MessageMediaGallery.vue';
import AttachmentRemoveButton from '@/components/common/AttachmentRemoveButton.vue';
import MediaUploadProgress from '@/components/common/MediaUploadProgress.vue';
import Icon from '@/components/common/Icon.vue';
import RoleMentionCard from '@/components/messages/RoleMentionCard.vue';
import { roleMentionColor } from '@/utils/roleMentions';
import VideoControls from '@/components/common/VideoControls.vue';
import InlineMarks from '@/components/common/InlineMarks';
import { activateStoppedLink } from '@/services/outsideLinks';
import { getInstanceDomain } from '@/services/instanceConfig';
import { withMediaHidden } from '@/utils/hiddenMedia';
import { useNativeVideoControls } from '@/composables/useVideoPlayerPreference';
import ConfirmationModal from '@/components/ConfirmationModal.vue';
import PollCard from '@/components/polls/PollCard.vue';
import RoleMenuCard from '@/components/roles/RoleMenuCard.vue';
import BotCard from '@/components/messages/BotCard.vue';
import { withCardsDrawn } from '@/utils/cardParts';
import { roleMenuPartOf } from '@/utils/roleMenu';
import StickerView from '@/components/stickers/StickerView.vue';
import { isStickerFallback, isStickerPart, withoutStickerFallbacks } from '@/utils/stickerParts';
import { groupMediaGalleryParts, type DisplayPart } from '@/utils/mediaGalleryUtils';
import { undecryptedDisplayParts } from '@/utils/channelEncryption';
import { getAttachmentThumbnailUrl } from '@/utils/storageImageUtils';
import { ensureMediaPartSources, isPrivateMediaPart, mediaLoadKey, mediaPartFileName, mediaPartGone, mediaPartSource, reportMediaPartError, resolveMediaPartUrl } from '@/services/privateMedia';
import { namedDownloadUrl, saveFile } from '@/services/downloads';
import { useLightbox } from '@/composables/useLightbox';
import { chatLightboxEntries, chatMediaKey, type ChatLightboxHelpers } from '@/utils/messageLightboxMedia';
import DriveGoneFile from '@/components/drive/DriveGoneFile.vue';
import { checkDriveFile, refusedDriveLink, remoteDriveUrl } from '@/services/drive/remoteDriveFiles';
import { musicEmbedFor } from '@/utils/musicEmbeds';
import { messageMediaUploadState } from '@/services/messageMediaUpload';
import {
  isDiscordCdnUrl,
  hasExpiredBridgedAttachment,
  requestAttachmentRefresh,
} from '@/services/attachmentRefresh';
import { parseEmbedUrl, isHarmonyInviteUrl } from '@/utils/embedDetection';
import { driveLinkFromUrl } from '@/services/drive/driveLinks';
import { profileLinkFromUrl } from '@/utils/profileLinks';
import { soleDriveLinkPart } from '@/utils/driveLinkContent';
import { linkPreviewMedia, soleGifLinkPart, type LinkPreviewMedia } from '@/utils/gifLinks';
import { useUnifiedEmoji } from '@/services/unifiedEmojiService';
import { gifService } from '@/services/GifService';
import { debug } from '@/utils/debug';
import { sanitizeUrl } from '@/utils/sanitize';
import { isUrlTrackingStrippingEnabled, stripTrackingParameters } from '@/utils/urlTrackerStripper';
import { isSpoilerFileName } from '@/utils/spoiler';
import { pollPartOf } from '@/utils/messagePoll';
import { chatLinkChip, type ChatLinkChip } from '@/composables/useChatLinkChips';
import { renderChatMessageText, type CodeBlock as RenderedCodeBlock } from '@/utils/chatMessageTextRenderer';
import { renderInlineRuns, SPOILER_GROUP_PREFIX, type InlineMark, type RunPart } from '@/utils/inlineMarkdownRuns';
import { convertEmoticons } from '@/utils/emoticons';
import { isImeKeyEvent } from '@/utils/editorShortcuts';
import { isMaskedUrlPart, maskedUrlsIn, shownLinkLabel } from '@/utils/maskedLinks';
import { useVisualTheme } from '@/composables/useVisualTheme';
import { bridgedMentionName, bridgedMentionPlainText, bridgedMentionPlatform, bridgedMentionTitle } from '@/utils/bridgedMentions';
import BridgeSourceBadge from '@/components/messages/BridgeSourceBadge.vue';
import { useInstanceSettingsStore } from '@/stores/useInstanceSettings';
import {
  defaultKlipyHomeUrl,
  KLIPY_WATERMARK_LOGO_URL,
  parseKlipyItemPageUrl,
  stripKlipyAttributionFragment,
  isStickerMessageUrl,
  isAiEmojiMessageUrl,
  parseKlipyKind,
} from '@/utils/klipyAttribution';
import { runtimeConfig } from '@/services/runtimeConfig';
import { isMassMentionWord } from '@/utils/massMentions';
import { useAnnouncer } from '@/composables/useAnnouncer';
import { useViewport } from '@/composables/useViewport';
import { focusElement } from '@/utils/a11y/focus';

export default defineComponent({
  name: 'UnifiedMessageContent',
  components: {
    BridgeSourceBadge,
    AutoSuggest,
    DisplayName,
    CodeBlock,
    ProviderEmbedSwitch,
    RichTextEditor,
    VoiceMessagePlayer,
    MessageMediaGallery,
    DriveGoneFile,
    AttachmentRemoveButton,
    MediaUploadProgress,
    ConfirmationModal,
    EncryptedGlyphPreview,
    Icon,
    RoleMentionCard,
    PollCard,
    RoleMenuCard,
    BotCard,
    StickerView,
    VideoControls,
    InlineMarks,
  },
  props: {
    content: {
      type: Array as PropType<MessagePart[]>,
      required: true
    },
    editableMessageId: {
      type: String as PropType<string | null>,
      default: null
    },
    messageId: {
      type: String,
      required: true
    },
    imageLoaded: {
      type: Object as PropType<Record<string, boolean>>,
      default: () => ({})
    },
    isSingleEmoji: {
      type: Boolean,
      default: false
    },
    editableContent: {
      type: String,
      default: ''
    },
    isSystem: {
      type: Boolean,
      default: false
    },
    embedPayloads: {
      type: Object as PropType<Record<string, EmbedPayload> | null>,
      default: null
    },
    encrypted: {
      type: Boolean,
      default: false
    },
    decrypted: {
      type: Boolean,
      default: false
    },
    canDecrypt: {
      type: Boolean,
      default: false
    },
    /**
     * Message encrypted with a key that no longer exists; it predates the
     * current encryption identity. Decryption can never succeed, so the UI
     * must not offer a click-to-decrypt retry.
     */
    unrecoverable: {
      type: Boolean,
      default: false
    },
    /** Why decryption failed (Message.decryption_error). */
    decryptionError: {
      type: String as PropType<DecryptionErrorKind | undefined>,
      default: undefined,
    },
    /** Decrypted, and an earlier message of another id holds its session index (Message.decryption_replayed). */
    replayed: {
      type: Boolean,
      default: false,
    },
    /**
     * Megolm v2 sender-binding verification result.
     *  - `true`      → signature verified
     *  - `false`     → decrypted, sender not cryptographically verified
     *                  (legacy v1 message, or sender has no signing key)
     *  - `undefined` → not applicable (plaintext / never went through decrypt)
     */
    senderVerified: {
      type: Boolean as PropType<boolean | undefined>,
      default: undefined,
    },
    metadata: {
      type: Object as PropType<Record<string, any> | null>,
      default: null
    },
    canEditAttachments: {
      type: Boolean,
      default: false,
    },
    /** The server's media is hidden on this instance (utils/hiddenMedia.ts). */
    mediaHidden: {
      type: Boolean,
      default: false,
    },
    /** Draw card parts; set for a bot's message only (utils/cardParts.ts). */
    cards: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['update:message', 'update:content', 'cancel-edit', 'image-loaded', 'embed-loaded', 'show-user-profile', 'hashtag-click', 'decrypt-message', 'remove-attachment'],
  setup(props, { emit }) {
    const nativeVideoControls = useNativeVideoControls();
    const { open: openLightbox } = useLightbox();
    const localEditableContent = ref(props.editableContent);
    // Attachments retained while editing. Seeded from the message's file parts
    // when edit mode opens, removable individually, merged back on save.
    const editableFiles = ref<FileContent[]>([]);
    // The sticker and its image fallback; an edit keeps both.
    const editableSticker = ref<MessagePart[]>([]);
    const editRichEditorRef = ref<InstanceType<typeof RichTextEditor> | null>(null);
    const { t } = useI18n();
    const { isMobileViewport, isTouchOnly } = useViewport();
    // Same test as RichTextEditor's phone Enter path.
    const isMobileEdit = computed(() => isMobileViewport.value || isTouchOnly);
    const visualTheme = useVisualTheme();
    const decrypting = ref(false);
    const instanceSettings = useInstanceSettingsStore();
    const showKlipyWatermark = computed(
      () => instanceSettings.settings.gifKlipyWatermarkEnabled,
    );

    // Inline attachments render downscaled (local jpg/png only); animated,
    // remote and sticker URLs pass through untouched. The lightbox opens the
    // original. Parts with a `path` resolve through privateMedia.
    const displayMediaUrl = (part: string | { url?: string; path?: string }) =>
      typeof part === 'string'
        ? getAttachmentThumbnailUrl(stripKlipyAttributionFragment(part))
        : mediaPartSource(part, 'thumbnail');
    const mediaSrc = (part: { url?: string; path?: string }) => mediaPartSource(part);
    // Players fetch past Content-Disposition; the browser's own Download item in their menu
    // saves under the part's name.
    const namedMediaSrc = (part: { url?: string; path?: string; fileName?: string }) => {
      const src = mediaSrc(part);
      return src ? namedDownloadUrl(src, mediaPartFileName(part)) : src;
    };
    // A file part downloads under its recorded name, from the remote object even while this
    // client still holds the bytes locally; the href is the same named URL for open-in-tab.
    const fileDownloadHref = (part: { url?: string; path?: string; fileName?: string }) => {
      const src = sanitizeUrl(mediaSrc(part) || '');
      return src ? namedDownloadUrl(src, mediaPartFileName(part)) : '';
    };
    const downloadFilePart = async (part: { url?: string; path?: string; fileName?: string }) => {
      // A Drive file of another instance is asked first; a refused one reads as its link instead.
      if (await checkDriveFile(part)) return;
      const url = (await resolveMediaPartUrl(part)) ?? sanitizeUrl(mediaSrc(part) || '');
      if (url) await saveFile(url, mediaPartFileName(part));
    };
    // A part whose object this client is uploading.
    const hasUpload = (part: { url?: string; path?: string }) =>
      isPrivateMediaPart(part) && !!messageMediaUploadState(part.path);
    const klipyWatermarkHref = (url: string) =>
      sanitizeUrl(parseKlipyItemPageUrl(url)) || defaultKlipyHomeUrl();
    const klipyWatermarkLogoUrl = KLIPY_WATERMARK_LOGO_URL;
    // Stickers render small and inline, with no lightbox or zoom.
    const isStickerMedia = (url: string) => isStickerMessageUrl(url);
    // Klipy AI emoji render as plain emoji: no watermark, no favorite, no lightbox.
    const isAiEmojiMedia = (url: string) => isAiEmojiMessageUrl(url);
    
    // Spoilers: `||text||` spans reveal on click; a file named SPOILER_* (Discord's
    // convention, kept by the bridge) stays covered until clicked.
    const revealedMediaSpoilers = reactive(new Set<string>());
    const isHiddenSpoiler = (part: { fileName?: string; url?: string; path?: string }) =>
      isSpoilerFileName(part.fileName) && !revealedMediaSpoilers.has(part.path || part.url || '');
    // The cover unmounts on reveal; focus moves to the media it covered.
    const revealMediaSpoiler = (part: { url?: string; path?: string }, event?: MouseEvent) => {
      const frame = event?.currentTarget instanceof HTMLElement ? event.currentTarget.closest('.media-frame') : null;
      const hadFocus = !!frame && frame.contains(document.activeElement);
      revealedMediaSpoilers.add(part.path || part.url || '');
      if (hadFocus) nextTick(() => focusElement(frame?.querySelector<HTMLElement>('.media-open, video') ?? null));
    };

    // Text spoilers come from v-html, whose sanitizer keeps no ARIA. Covered
    // ones become buttons named "Spoiler, hidden" whose text stays out of the
    // accessibility tree (a button's content is presentational); revealing one
    // turns it back into text and speaks it.
    const rootRef = ref<HTMLElement | null>(null);
    const { polite } = useAnnouncer();
    const enhanceTextSpoilers = () => {
      const root = rootRef.value;
      if (!root) return;
      for (const spoiler of Array.from(root.querySelectorAll<HTMLElement>('.md-spoiler:not(.revealed):not([role])'))) {
        spoiler.setAttribute('role', 'button');
        spoiler.setAttribute('tabindex', '0');
        spoiler.setAttribute('aria-expanded', 'false');
        spoiler.setAttribute('aria-label', t('messageA11y.spoiler.hidden'));
      }
    };
    onMounted(enhanceTextSpoilers);
    onUpdated(enhanceTextSpoilers);

    const revealOne = (spoiler: HTMLElement) => {
      spoiler.classList.add('revealed');
      spoiler.removeAttribute('role');
      spoiler.removeAttribute('aria-label');
      spoiler.removeAttribute('aria-expanded');
      if (spoiler.hasAttribute('tabindex')) spoiler.setAttribute('tabindex', '-1');
    };
    // A spoiler split around a link or mention is one spoiler: its pieces reveal together.
    const spoilerPieces = (spoiler: HTMLElement): HTMLElement[] => {
      const group = Array.from(spoiler.classList).find((c) => c.startsWith(SPOILER_GROUP_PREFIX));
      const root = rootRef.value;
      return group && root ? Array.from(root.querySelectorAll<HTMLElement>(`.${group}`)) : [spoiler];
    };
    // A link inside `||…||` carries the spoiler as a mark (utils/inlineMarkdownRuns); its media
    // stays covered and its preview card out until that spoiler is revealed. The revealed
    // groups are state, as the media is template, not v-html.
    const revealedSpoilerGroups = reactive(new Set<string>());
    const spoilerGroupOf = (spoiler: Element): string | undefined =>
      Array.from(spoiler.classList).find((c) => c.startsWith(SPOILER_GROUP_PREFIX));
    const linkSpoilerGroup = (partIndex: number): string | null => {
      const mark = marksAt(partIndex).find((m) => m.className.split(' ').includes('md-spoiler'));
      if (!mark) return null;
      return mark.className.split(' ').find((c) => c.startsWith(SPOILER_GROUP_PREFIX)) ?? `md-spoiler-part-${partIndex}`;
    };
    const isCoveredLink = (partIndex: number): boolean => {
      const group = linkSpoilerGroup(partIndex);
      return !!group && !revealedSpoilerGroups.has(group);
    };
    const revealSpoilerElement = (spoiler: HTMLElement) => {
      for (const piece of spoilerPieces(spoiler)) revealOne(piece);
      const group = spoilerGroupOf(spoiler);
      if (group) revealedSpoilerGroups.add(group);
    };
    // The cover unmounts on reveal; focus moves to the media it covered.
    const revealLinkSpoiler = (partIndex: number, event?: MouseEvent) => {
      const group = linkSpoilerGroup(partIndex);
      if (!group) return;
      const frame = event?.currentTarget instanceof HTMLElement ? event.currentTarget.closest('.media-frame') : null;
      const hadFocus = !!frame && frame.contains(document.activeElement);
      const root = rootRef.value;
      if (root) for (const piece of Array.from(root.querySelectorAll<HTMLElement>(`.${group}`))) revealOne(piece);
      revealedSpoilerGroups.add(group);
      nextTick(enhanceEmojiInfo);
      if (hadFocus) nextTick(() => focusElement(frame?.querySelector<HTMLElement>('.media-open, video') ?? null));
    };
    const revealTextSpoiler = (event: MouseEvent) => {
      const spoiler = (event.target as HTMLElement | null)?.closest<HTMLElement>('.md-spoiler');
      if (!spoiler || spoiler.classList.contains('revealed')) return;
      revealSpoilerElement(spoiler);
      event.stopPropagation();
    };
    const onTextKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const emoji = emojiInfoElementOf(event.target);
      if (emoji && emoji === event.target) {
        const target = emojiInfoTargetOf(emoji);
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        openEmojiInfo(emoji, target, { via: 'keyboard' });
        return;
      }
      const spoiler = (event.target as HTMLElement | null)?.closest<HTMLElement>('.md-spoiler[role="button"]');
      if (!spoiler) return;
      event.preventDefault();
      event.stopPropagation();
      const text = spoilerPieces(spoiler).map((piece) => piece.textContent ?? '').join('');
      revealSpoilerElement(spoiler);
      polite(t('messageA11y.spoiler.revealed', { text: text.trim() }));
      nextTick(enhanceEmojiInfo);
    };

    // Emoji info (components/emoji/EmojiInfoHost.vue). Custom emoji parts map to their part's
    // emoji; unicode emoji of v-html text are read from the element. An emoji under a covered
    // spoiler, or inside a link, mention or other control, opens nothing.
    const emojiParts = new WeakMap<Element, unknown>();
    const bindEmojiPart = (el: unknown, emoji: unknown) => {
      if (el instanceof Element) emojiParts.set(el, emoji);
    };
    const resolveForInfo: EmojiResolver = (input) => {
      const resolved = resolveEmoji(input);
      return {
        unicode: resolved.unicode,
        shortcode: resolved.shortcode,
        imageUrl: resolved.display.type === 'svg' ? resolved.display.content : null,
      };
    };
    const emojiInfoTargetOf = (el: Element): EmojiInfoTarget | null =>
      emojiParts.has(el) ? emojiInfoTargetFromPart(emojiParts.get(el)) : emojiInfoTargetFromElement(el, resolveForInfo);
    const EMOJI_INFO_SELECTOR = '.emoji-icon, img.inline-emoji, .native-emoji';
    const EMOJI_INFO_BLOCKED = 'a, button, .mention, [role="button"], [role="link"], [role="option"], [role="menuitem"], .md-spoiler:not(.revealed)';
    const enhanceEmojiInfo = () => {
      const display = rootRef.value?.querySelector('.content-display');
      if (!display) return;
      for (const el of Array.from(display.querySelectorAll<HTMLElement>(EMOJI_INFO_SELECTOR))) {
        if (el.hasAttribute('data-emoji-info')) continue;
        if (el.parentElement?.closest(EMOJI_INFO_BLOCKED)) continue;
        if (!emojiInfoTargetOf(el)) continue;
        el.setAttribute('data-emoji-info', '');
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.setAttribute('aria-haspopup', 'dialog');
      }
    };
    onMounted(enhanceEmojiInfo);
    onUpdated(enhanceEmojiInfo);
    const emojiInfoElementOf = (node: EventTarget | null): HTMLElement | null => {
      const el = node instanceof Element ? node.closest<HTMLElement>('[data-emoji-info]') : null;
      if (!el || !rootRef.value?.contains(el) || el.closest('.md-spoiler:not(.revealed)')) return null;
      return el;
    };
    const onContentClick = (event: MouseEvent) => {
      const emoji = emojiInfoElementOf(event.target);
      const target = emoji ? emojiInfoTargetOf(emoji) : null;
      if (!emoji || !target) {
        const covered = (event.target as HTMLElement | null)?.closest('.md-spoiler:not(.revealed)');
        revealTextSpoiler(event);
        if (covered) nextTick(enhanceEmojiInfo);
        return;
      }
      event.stopPropagation();
      openEmojiInfo(emoji, target, { via: 'click' });
    };
    const onEmojiPointerOver = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      const emoji = emojiInfoElementOf(event.target);
      if (!emoji) return;
      const related = event.relatedTarget;
      if (related instanceof Node && emoji.contains(related)) return;
      const target = emojiInfoTargetOf(emoji);
      if (target) hoverEmojiInfo(emoji, target);
    };
    const onEmojiPointerOut = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      const emoji = emojiInfoElementOf(event.target);
      if (!emoji) return;
      const related = event.relatedTarget;
      if (related instanceof Node && emoji.contains(related)) return;
      leaveEmojiInfo();
    };

    // Text alternative of an image part: its description, else what it is. The
    // file name is never used.
    const imageAltText = (part: { url?: string; altText?: unknown }): string => {
      const alt = typeof part.altText === 'string' ? part.altText.trim() : '';
      if (alt) return alt;
      const url = part.url ?? '';
      if (isStickerMessageUrl(url)) return t('messageA11y.image.sticker');
      if (isAiEmojiMessageUrl(url)) return t('messageA11y.image.emoji');
      if (isAnimatedImage(url)) return t('messageA11y.image.gif');
      return t('messageA11y.image.noDescription');
    };

    // GIF favorites state
    const hoveredImageUrl = ref<string | null>(null);
    const favoriteGifUrls = ref<Set<string>>(new Set());
    
    const { resolveEmoji, isNativePack, isLoaded: emojiServiceLoaded } = useUnifiedEmoji();

    // Lazy bridged-attachment refresh: when a message carries an expired Discord
    // CDN URL, ask the gateway to re-sign it (only acts when the instance is in
    // 'refresh' mode; coalesced per message). Proactive on render + on load error.
    const maybeRefreshExpiredAttachments = () => {
      if (hasExpiredBridgedAttachment(props.content)) {
        requestAttachmentRefresh(props.messageId);
      }
    };
    const onAttachmentMediaError = (
      url: string,
      part?: { url?: string; path?: string },
      variant: 'original' | 'thumbnail' = 'original',
    ) => {
      if (isDiscordCdnUrl(url)) requestAttachmentRefresh(props.messageId);
      reportMediaPartError(part, variant);
    };
    onMounted(maybeRefreshExpiredAttachments);
    watch(() => props.content, maybeRefreshExpiredAttachments);

    // Mounted on first use: an always-mounted modal costs four component
    // instances per message row.
    const removeAttachmentConfirmMounted = ref(false);
    const showRemoveAttachmentConfirm = ref(false);
    const pendingRemoveAttachmentUrl = ref<string | null>(null);

    const requestRemoveAttachment = async (url: string) => {
      if (!props.canEditAttachments) return;
      pendingRemoveAttachmentUrl.value = url;
      if (!removeAttachmentConfirmMounted.value) {
        // Mounts closed first so the enter transition runs.
        removeAttachmentConfirmMounted.value = true;
        await nextTick();
      }
      showRemoveAttachmentConfirm.value = true;
    };

    const cancelRemoveAttachment = () => {
      showRemoveAttachmentConfirm.value = false;
      pendingRemoveAttachmentUrl.value = null;
    };

    const confirmRemoveAttachment = () => {
      if (!pendingRemoveAttachmentUrl.value) return;
      emit('remove-attachment', props.messageId, pendingRemoveAttachmentUrl.value);
      cancelRemoveAttachment();
    };
    
    // Seeded from the prop, then kept merged by the watcher below.
    const imageLoadedState = reactive<Record<string, boolean>>({ ...props.imageLoaded });

    const { notifyPlaybackStarted } = useFloatingVideo();
    const floatingVideos = useFloatingVideoRefs();
    const bindVideoContainer = (partIndex: number, el: unknown) => {
      floatingVideos.bind(partIndex, el, { type: 'video', messageId: props.messageId });
    };
    
    watch(() => props.imageLoaded, (newValue) => {
      Object.assign(imageLoadedState, newValue);
    }, { deep: true });
    
    const handleImageLoad = (url: string) => {
      imageLoadedState[url] = true;
      emit('image-loaded', url);
    };

    const handleEmojiLoadError = (e: Event) => {
      const img = e.target as HTMLImageElement;
      if (!img) return;
      img.onerror = null;
      img.style.display = 'none';
      const fallback = document.createElement('span');
      fallback.className = 'emoji-icon emoji-fallback';
      fallback.title = img.alt || t('message.brokenEmoji');
      fallback.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="2" y1="2" x2="22" y2="22"/><path d="M10.41 10.41a2 2 0 1 1-2.83-2.83"/><path d="M21 15V5a2 2 0 0 0-2-2H9"/><path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59"/></svg>';
      img.parentNode?.insertBefore(fallback, img);
    };
    
    const handleEmbedLoad = () => {
      emit('embed-loaded');
    };
    
    const handleVideoPlay = (event: Event) => {
      notifyPlaybackStarted(event.target as HTMLElement);
    };
    
    // GIF favorites helpers
    const isAnimatedImage = (url: string): boolean => {
      if (!url) return false;
      const lowerUrl = url.toLowerCase();
      // Extension and known GIF hosts only; animated webp/apng are not detected.
      return lowerUrl.includes('.gif') || 
             lowerUrl.includes('tenor.com') || 
             lowerUrl.includes('giphy.com') ||
             lowerUrl.includes('klipy.com') ||
             lowerUrl.includes('/gif') ||
             false;
    };

    // True for GIFs sourced from Klipy (host-based). Drives the KLIPY
    // attribution watermark, which must only appear on Klipy content.
    const isKlipyMedia = (url: string): boolean => {
      if (!url) return false;
      if (parseKlipyItemPageUrl(url) || isStickerMessageUrl(url)) return true;
      return url.toLowerCase().includes('klipy.com');
    };
    
    const isGifFavorited = (url: string): boolean => {
      return favoriteGifUrls.value.has(stripKlipyAttributionFragment(url));
    };
    
    const toggleGifFavorite = async (url: string) => {
      const mediaUrl = stripKlipyAttributionFragment(url);
      // Route the favorite into its matching media tab (gif/sticker/clip/meme/ai-emoji).
      const mediaType = parseKlipyKind(url);
      const result = await gifService.toggleFavoriteByUrl(mediaUrl, mediaUrl, null, mediaType);
      if (!result.error) {
        if (result.isFavorite) {
          favoriteGifUrls.value.add(mediaUrl);
        } else {
          favoriteGifUrls.value.delete(mediaUrl);
        }
        favoriteGifUrls.value = new Set(favoriteGifUrls.value);
      }
    };
    
    const loadGifFavorites = async () => {
      const favorites = await gifService.getFavorites();
      favoriteGifUrls.value = new Set(favorites.map(f => f.gif_url));
    };
    
    onMounted(() => {
      loadGifFavorites();
    });
    
    const getCurrentText = () => editRichEditorRef.value?.getPlainText?.() ?? localEditableContent.value;
    const updateText = (newText: string, cursorPosition?: number) => {
      localEditableContent.value = newText;
      emit('update:content', newText);
      nextTick(() => {
        const r = editRichEditorRef.value;
        if (r) {
          r.skipNextWatch = true;
          r.renderContent(newText, true);
          nextTick(() => {
            if (r.focus) r.focus();
            if (cursorPosition != null && r.setCursorPosition) r.setCursorPosition(cursorPosition);
          });
        }
      });
    };
    // Edit mode only. An instance carries a useServerPermissions instance and
    // window listeners, so a row creates it on its first edit rather than on
    // mount.
    let autoSuggestScope: EffectScope | null = null;
    const autoSuggest = shallowRef<ReturnType<typeof useAutoSuggest> | null>(null);
    const ensureAutoSuggest = (): ReturnType<typeof useAutoSuggest> => {
      if (!autoSuggest.value) {
        autoSuggestScope = effectScope();
        autoSuggest.value = autoSuggestScope.run(() => useAutoSuggest(editRichEditorRef, getCurrentText, updateText, { mode: 'chat', enableCommands: false }))!;
      }
      return autoSuggest.value;
    };
    // Pre-flush: the instance exists before the edit block renders.
    watch(() => props.editableMessageId === props.messageId, (editing) => {
      if (editing) ensureAutoSuggest();
    }, { immediate: true });
    onUnmounted(() => {
      autoSuggestScope?.stop();
    });

    // Composer text of an emoji part; the document copy handler
    // (utils/emojiClipboard) writes it for the image.
    const emojiPartToken = (emoji: unknown): string | undefined => {
      const discord = discordEmojiPartText(emoji);
      if (discord) return discord;
      const name = (emoji as { name?: unknown } | null)?.name;
      return typeof name === 'string' && name ? `:${name}:` : undefined;
    };

    const isImageUrl = (url: string): boolean => {
      if (!url) return false;
      return /\.(jpg|jpeg|png|gif|webp|bmp|svg)(?:[?#].*)?$/i.test(url);
    };

    const isVideoUrl = (url: string): boolean => {
      if (!url) return false;
      return /\.(mp4|webm|ogg|avi|mov|wmv|flv|m4v)(?:[?#].*)?$/i.test(url);
    };

    // metadata.suppress_embeds (set_message_embeds_suppressed) hides every preview and inline
    // media of the message; its links render as <url> parts do.
    const embedsSuppressed = computed(() => props.metadata?.suppress_embeds === true);
    // The link as shown and opened; part.url keeps what the sender wrote.
    const shownUrl = (url: string): string => (isUrlTrackingStrippingEnabled() ? stripTrackingParameters(url) : url);

    const showsPreview = (part: MessagePart): boolean => {
      const preview = (part as { preview?: unknown }).preview;
      return preview !== false && preview !== 'false';
    };

    // An undecrypted message renders its ciphertext part alone: the mention
    // parts stored beside it are server metadata, not message content. A poll
    // renders its card alone: the text part beside it spells the poll out for
    // text-only readers.
    const roleMenu = computed(() => roleMenuPartOf(props.content));

    // A picture, video or sound of a Drive file of another instance that failed to load has its
    // url asked (remoteDriveFiles). Load errors do not bubble: they are caught in the capture
    // phase, grouped media included. The element's src attribute is the part's url.
    const onDriveMediaError = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLImageElement || target instanceof HTMLMediaElement)) return;
      const src = target.getAttribute('src');
      if (!src) return;
      const part = props.content.find((p) =>
        p && typeof p === 'object' && p.type === 'file' && p.url === src && remoteDriveUrl(p));
      if (part) void checkDriveFile(part);
    };

    // A Drive file of another instance whose url answers 403 or 404 (remoteDriveFiles) reads as
    // its link, a plain link without preview, on a line of its own as the file stood; it is
    // dropped when the message holds that link.
    const withRefusedDriveFilesAsLinks = (parts: MessagePart[]): MessagePart[] => {
      const links = parts.map((part) => refusedDriveLink(part));
      if (!links.some(Boolean)) return parts;
      const written = new Set(parts.flatMap((part) =>
        part && typeof part === 'object' && part.type === 'url' ? [part.url] : []));
      const out: MessagePart[] = [];
      parts.forEach((part, i) => {
        const link = links[i];
        if (!link) {
          out.push(part);
          return;
        }
        if (written.has(link)) return;
        const before = out[out.length - 1];
        if (before && typeof before === 'object' && (before.type === 'text' || before.type === 'url')
            && !(before.type === 'text' && /\n$/.test(before.text ?? ''))) {
          out.push({ type: 'text', text: '\n' } as MessagePart);
        }
        out.push({ type: 'url', url: link, preview: false } as MessagePart);
      });
      return out;
    };

    const displayContent = computed(() => {
      if (props.encrypted && !props.decrypted) return undecryptedDisplayParts(props.content);
      if (pollPartOf(props.content)) {
        return props.content.filter((part) => part && typeof part === 'object' && part.type === 'poll');
      }
      // A role menu renders its card alone, as a poll does.
      if (roleMenu.value) {
        return props.content.filter((part) => part && typeof part === 'object' && part.type === 'role_menu');
      }
      const drawn = withUnmatchedMentionsAsText(withoutStickerFallbacks(withCardsDrawn(props.content, props.cards)));
      if (props.mediaHidden) return withMediaHidden(drawn);
      const content = withRefusedDriveFilesAsLinks(drawn);
      return groupMediaGalleryParts(
        coalesceInlineContentForMarkdown(
          embedsSuppressed.value
            ? content.map((part) =>
                part && typeof part === 'object' && part.type === 'url' ? { ...part, preview: false } : part)
            : content,
          (url) => isImageUrl(url) || isVideoUrl(url),
        ),
      );
    });
    const instanceDomain = getInstanceDomain();

    const isAudioUrl = (url: string): boolean => {
      if (!url) return false;
      return /\.(mp3|wav|ogg|flac|aac|m4a|opus|webm)(?:[?#].*)?$/i.test(url);
    };

    // The url part of a Drive link that is the whole message: its text is not shown.
    const soleDriveLink = computed(() => soleDriveLinkPart(displayContent.value));

    const formatFileSize = (bytes: number): string => {
      if (bytes === 0) return '0 Bytes';
      const k = 1024;
      const sizes = ['Bytes', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    };

    const resolveEmbedPayload = (part: MessagePart): EmbedPayload | null => {
      if (embedsSuppressed.value || chatLink(part)) return null;
      if (part && typeof part === 'object' && part.type === 'url' && !showsPreview(part)) {
        return null;
      }

      const embeds = props.embedPayloads;

      if (embeds && part && typeof part === 'object') {
        if (part.type === 'embed' && part.previewId) {
          const found = embeds[part.previewId];
          if (found) return found;
        }

        if (part.type === 'url' && part.embedId) {
          const found = embeds[part.embedId];
          if (found) return found;
        }
      }

      if (part && typeof part === 'object' && 'url' in part && part.url) {
        const parsed = parseEmbedUrl(part.url);
        if (parsed && isHarmonyInviteUrl(parsed)) {
          return {
            cacheKey: `invite-${part.url}`,
            url: part.url,
            normalizedUrl: part.url,
            provider: 'harmony-invite',
            fetchedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
          };
        }
        if (driveLinkFromUrl(part.url)) {
          return {
            cacheKey: `drive-${part.url}`,
            url: part.url,
            normalizedUrl: part.url,
            provider: 'harmony-drive',
            fetchedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
          };
        }
        // An account link the database did not preview (another host of this instance, a
        // federated message): the card reads the account itself.
        const profile = profileLinkFromUrl(part.url);
        if (profile) {
          return {
            cacheKey: `profile-${part.url}`,
            url: part.url,
            normalizedUrl: part.url,
            provider: 'harmony-profile',
            profile,
            fetchedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
          };
        }
        // A music link the server never previewed still gets its player.
        const music = part.type === 'url' ? musicEmbedFor(part.url) : null;
        if (music) {
          return {
            cacheKey: `music-${part.url}`,
            url: part.url,
            normalizedUrl: part.url,
            provider: music.provider,
            fetchedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
          };
        }
      }

      return null;
    };

    /** The media an embed renders as instead of a link card (utils/gifLinks.linkPreviewMedia). */
    const embedMedia = (part: MessagePart): LinkPreviewMedia | null => {
      // A link to a media file already plays or shows inline; its preview answers with the
      // same file.
      if (part && typeof part === 'object' && part.type === 'url' && showsPreview(part)
          && (isImageUrl(part.url) || isVideoUrl(part.url) || isAudioUrl(part.url))) {
        return null;
      }
      return linkPreviewMedia(resolveEmbedPayload(part));
    };

    // Embed media that did not load: its link shows again.
    const failedEmbedMedia = reactive(new Set<string>());
    const onEmbedMediaError = (url: string) => {
      failedEmbedMedia.add(url);
    };

    // A preview part of a masked link's URL opens like the link.
    const maskedUrls = computed(() => maskedUrlsIn(props.content));

    // The url part of a GIF link that is the whole message: its text is out of sight.
    const soleGifLink = computed(() => soleGifLinkPart(displayContent.value, (part) => {
      const media = embedMedia(part as MessagePart);
      return media && !failedEmbedMedia.has(media.url) ? media : null;
    }));

    const formatMentionDisplay = (mentionPart: any): string => {
      try {
        const bridged = bridgedMentionPlainText(mentionPart);
        if (bridged) return bridged;
        if (mentionPart.isLocal) {
          return `@${mentionPart.username}`;
        } else {
          return `@${mentionPart.username}@${mentionPart.domain}`;
        }
      } catch (error) {
        debug.error('Error formatting mention display:', error, { mentionPart });
        if (mentionPart.mention) {
          return formatLegacyMentionDisplay(mentionPart.mention, mentionPart.userId);
        }
        return '@unknown';
      }
    };

    // storedMention format: @uuid@domain. Displayed as @username for local
    // users, @username@domain for remote.
    const formatLegacyMentionDisplay = (storedMention: string, userId: string): string => {
      
      try {
        const mentionMatch = storedMention.match(/^@([^@]+)@(.+)$/);
        if (!mentionMatch) {
          return storedMention;
        }
        
        const [, , domain] = mentionMatch;
        
        const userProfile = userDataService.getUserProfile(userId);
        
        if (userProfile) {
          if (userProfile.isLocal) {
            return `@${userProfile.username}`;
          } else {
            return `@${userProfile.username}@${userProfile.domain || domain}`;
          }
        } else {
          // Profile not cached: fall back to the stored form.
          return storedMention;
        }
      } catch (error) {
        debug.error('Error formatting legacy mention display:', error, { storedMention, userId });
        return storedMention;
      }
    };

    // Wrapper around the pure renderer in `chatMessageTextRenderer.ts`.
    // XSS-relevant logic lives there so it can be tested in isolation;
    // this supplies the component's reactive emoji and theme state.
    const renderTextContent = (text: string) =>
      renderChatMessageText(text, {
        isNativePack: isNativePack.value,
        emojiServiceLoaded: emojiServiceLoaded.value,
        resolveEmoji,
        isSingleEmoji: props.isSingleEmoji,
        greentextEnabled: visualTheme.currentSettings.value.greentextEnabled !== false,
        convertEmoticons: visualTheme.currentSettings.value.renderEmoticonsAsEmoji !== false,
      });

    type TextSegment = { type: 'text' | 'codeblock'; content?: string; code?: string; language?: string };

    // Splits rendered text on code-block placeholders, interleaving CodeBlock segments.
    const renderTextSegments = (text: string) => {
      const { renderedText, codeBlocks } = renderTextContent(text);
      return splitCodeBlockSegments(renderedText, codeBlocks);
    };

    const splitCodeBlockSegments = (renderedText: string, codeBlocks: RenderedCodeBlock[]): TextSegment[] => {
      const segments: TextSegment[] = [];
      
      if (codeBlocks.length === 0) {
        if (renderedText) segments.push({ type: 'text', content: renderedText });
        return segments;
      }
      
      let remainingText = renderedText;
      
      codeBlocks.forEach((codeBlock) => {
        const placeholder = codeBlock.id;
        const placeholderIndex = remainingText.indexOf(placeholder);
        
        if (placeholderIndex !== -1) {
          const beforeText = remainingText.substring(0, placeholderIndex);
          if (beforeText) {
            segments.push({ type: 'text', content: beforeText });
          }
          
          segments.push({ 
            type: 'codeblock', 
            code: codeBlock.code, 
            language: codeBlock.language 
          });
          
          remainingText = remainingText.substring(placeholderIndex + placeholder.length);
        }
      });
      
      if (remainingText) {
        segments.push({ type: 'text', content: remainingText });
      }
      
      return segments;
    };

    // Text parts render by inline run (utils/inlineMarkdownRuns): markdown spans the links,
    // mentions and emoji between them. Emoticons convert part by part first, as each part's
    // edges count as whitespace there.
    const runPartKind = (part: DisplayPart): RunPart => {
      if (!part || typeof part !== 'object') return { kind: 'block' };
      switch (part.type) {
        case 'text': {
          const text = part.text || '';
          const convert = visualTheme.currentSettings.value.renderEmoticonsAsEmoji !== false;
          return { kind: 'text', text: convert ? convertEmoticons(text) : text };
        }
        case 'mention':
        case 'role_mention':
        case 'hashtag':
        case 'channel_mention':
        case 'emoji':
        case 'url':
          return { kind: 'inline' };
        default:
          return { kind: 'block' };
      }
    };
    const inlineRuns = computed(() => {
      if (props.encrypted && !props.decrypted) return null;
      const options = {
        isNativePack: isNativePack.value,
        emojiServiceLoaded: emojiServiceLoaded.value,
        resolveEmoji,
        isSingleEmoji: props.isSingleEmoji,
        greentextEnabled: visualTheme.currentSettings.value.greentextEnabled !== false,
        convertEmoticons: false,
      };
      return renderInlineRuns(
        displayContent.value.map(runPartKind),
        (text) => renderChatMessageText(text, options),
      );
    });
    // Parts drawn as a block below the text line: preview cards, media, files, polls, stickers.
    const BLOCK_PART_TYPES = new Set(['file', 'poll', 'role_menu', 'card', 'sticker', 'media_gallery', 'media_hidden']);
    const drawsBlock = (partIndex: number): boolean => {
      const part = displayContent.value[partIndex] as any;
      if (!part || typeof part !== 'object') return false;
      if (BLOCK_PART_TYPES.has(part.type)) return true;
      if (part.type === 'embed') return !!resolveEmbedPayload(part);
      // A url part with its preview off (<url>, suppressed embeds) is an inline link.
      if (part.type !== 'url' || typeof part.url !== 'string' || !showsPreview(part) || isCoveredLink(partIndex)) return false;
      return !!resolveEmbedPayload(part) || isImageUrl(part.url) || isVideoUrl(part.url) || isAudioUrl(part.url);
    };
    // Text after a block already starts on its own line: the line breaks it begins with would
    // only add an empty gap under the block.
    const withoutLeadingBreaks = (segments: TextSegment[]): TextSegment[] => {
      const first = segments[0];
      if (!first || first.type !== 'text' || !first.content) return segments;
      const content = first.content.replace(/^(?:\s|<br\s*\/?>)+/i, '');
      return content ? [{ ...first, content }, ...segments.slice(1)] : segments.slice(1);
    };
    const textSegmentsAt = (partIndex: number, text: string, piece?: number): TextSegment[] => {
      const rendered = inlineRuns.value?.text[partIndex];
      const segments = rendered
        ? splitCodeBlockSegments(piece !== undefined && rendered.pieces ? rendered.pieces[piece]?.html ?? '' : rendered.html, rendered.codeBlocks)
        : renderTextSegments(text);
      return (piece === undefined || piece === 0) && drawsBlock(partIndex - 1) ? withoutLeadingBreaks(segments) : segments;
    };
    const NO_MARKS: InlineMark[] = [];
    const marksAt = (partIndex: number): InlineMark[] => inlineRuns.value?.marks[partIndex] ?? NO_MARKS;

    // Consecutive parts and text pieces in one lifted quote share a group drawn as one
    // blockquote; the rest form groups with no element of their own.
    const QUOTE_MARKS: InlineMark[] = [{ tag: 'blockquote', className: 'md-blockquote' }];
    interface RenderItem { part: DisplayPart; partIndex: number; piece?: number }
    interface RenderGroup { key: string; marks: InlineMark[]; items: RenderItem[] }
    const renderGroups = computed<RenderGroup[]>(() => {
      const runs = inlineRuns.value;
      const groups: RenderGroup[] = [];
      let open: RenderGroup | null = null;
      let openQuote: number | undefined;
      const add = (item: RenderItem, quote: number | undefined) => {
        if (!open || quote !== openQuote) {
          open = { key: `${item.partIndex}-${item.piece ?? ''}`, marks: quote === undefined ? NO_MARKS : QUOTE_MARKS, items: [] };
          openQuote = quote;
          groups.push(open);
        }
        open.items.push(item);
      };
      displayContent.value.forEach((part, partIndex) => {
        const pieces = runs?.text[partIndex]?.pieces;
        if (pieces) pieces.forEach((p, piece) => add({ part, partIndex, piece }, p.quote));
        else add({ part, partIndex }, runs?.quotes[partIndex]);
      });
      return groups;
    });

    watch(() => props.editableContent, (newVal) => {
      // Guard against a write-back loop through the editor.
      if (newVal !== localEditableContent.value) {
        localEditableContent.value = newVal;
      }
      nextTick(() => {
        if (editRichEditorRef.value && props.editableMessageId === props.messageId) {
          autoResizeEditArea();
        }
      });
    });

    // Cursor goes to end of text when edit mode opens. setTimeout(0) runs
    // after all microtasks (Vue nextTicks, RichTextEditor's onMounted
    // renderContent, its internal nextTick cursor restore), so this
    // setCursorPosition applies last.
    watch(() => props.editableMessageId, (newVal) => {
      if (newVal === props.messageId) {
        // Snapshot the message's current attachments into the editable list.
        editableFiles.value = extractFileParts(withoutStickerFallbacks(props.content));
        editableSticker.value = props.content.filter((p) => isStickerPart(p) || isStickerFallback(p, props.content));
        setTimeout(() => {
          const r = editRichEditorRef.value;
          if (r) {
            autoResizeEditArea();
            if (r.focus) r.focus();
            const len = localEditableContent.value.length;
            if (r.setCursorPosition) r.setCursorPosition(len);
          }
        }, 0);
      } else {
        editableFiles.value = [];
        editableSticker.value = [];
      }
    });

    const removeEditFile = (index: number) => {
      editableFiles.value = editableFiles.value.filter((_, i) => i !== index);
    };

    const isEditFileImage = (file: FileContent): boolean => {
      return file.fileType === 'image' || /\.(jpg|jpeg|png|gif|webp|bmp|svg)(?:[?#].*)?$/i.test(file.url || '');
    };

    const isEditFileVideo = (file: FileContent): boolean => {
      return file.fileType === 'video' || /\.(mp4|webm|mov|m4v)(?:[?#].*)?$/i.test(file.url || '');
    };

    const autoResizeEditArea = () => {
      // RichTextEditor handles its own height; no-op for edit mode
    };

    const handleRichEditorUpdate = (value: string) => {
      localEditableContent.value = value;
      emit('update:content', value);
    };

    // Mirrors MessageInput.handleCursorPositionChanged. The editor emits the
    // caret offset before it re-renders formatted text; a caret read after
    // that re-render sees the rebuilt DOM without a selection.
    const handleEditCursorPositionChanged = (position: number) => {
      const text = editRichEditorRef.value?.getPlainText?.() ?? localEditableContent.value;
      ensureAutoSuggest().handleInput(text, position);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      // Enter and Escape of an open composition commit or cancel it, not the edit.
      if (isImeKeyEvent(event)) return;
      const suggest = ensureAutoSuggest();
      // Auto-suggest claims keys first. Escape with the popup open closes the
      // popup only; the edit stays open.
      if (suggest.handleKeyDown(event)) {
        if (event.key === 'Escape') event.stopPropagation();
        return;
      }
      
      if (event.key === 'Enter' && !event.shiftKey) {
        // Unconsumed, RichTextEditor inserts the line break.
        if (isMobileEdit.value) return;
        if (!suggest.state.value.isActive) {
          event.preventDefault();
          handleSaveEdit();
        }
        return;
      }
      
      if (event.key === 'Escape') {
        event.preventDefault();
        handleCancelEdit();
        return;
      }
    };

    const handleSuggestionSelect = (suggestion: SuggestionItem) => {
      if (!editRichEditorRef.value) return;
      const suggest = ensureAutoSuggest();
      const newValue = suggest.selectSuggestion(suggestion);
      if (newValue !== localEditableContent.value) {
        const cursorPosition = suggest.state.value.triggerPosition + (suggestion.insertText?.length ?? 0);
        updateText(newValue, cursorPosition);
      }
    };

    const handleSaveEdit = () => {
      autoSuggest.value?.closeSuggestions();
      
      const content = localEditableContent.value.trim();

      // File-only messages are valid. Cancel only when nothing would remain.
      if (!content && editableFiles.value.length === 0 && editableSticker.value.length === 0) {
        handleCancelEdit();
        return;
      }
      
      try {
        emit('update:message', props.messageId, content, [...editableSticker.value, ...editableFiles.value]);
      } catch (e) {
        debug.error('Error in handleSaveEdit:', e);
      }
    };

    const handleCancelEdit = () => {
      autoSuggest.value?.closeSuggestions();
      emit('cancel-edit');
    };

    const handleHashtagClick = (hashtag: string, event: MouseEvent) => {
      event.stopPropagation();
      debug.log('Hashtag clicked:', hashtag);
      emit('hashtag-click', hashtag);
    };

    const channelMentionHref = (part: any): string | undefined => {
      if (!part?.channelId || !part?.serverId) return undefined;
      const query = part.messageId ? `?messageId=${encodeURIComponent(part.messageId)}` : '';
      return `/chat/${part.serverId}/${part.channelId}${query}`;
    };

    // A masked link keeps its label.
    const chatLink = (part: any) => (part?.type === 'url' && !part.label ? chatLinkChip(part.url) : null);

    const openChatLink = async (chip: ChatLinkChip, event: MouseEvent) => {
      event.stopPropagation();
      const { default: router } = await import('@/router');
      router.push(chip.target.path);
    };

    const handleChannelMentionClick = async (part: any, event: MouseEvent) => {
      event.stopPropagation();
      if (!part?.channelId || !part?.serverId) return;
      const { default: router } = await import('@/router');
      router.push({
        name: 'ChatChannel',
        params: { serverId: part.serverId, channelId: part.channelId },
        // Share-link references jump to the exact message (ChatView watches
        // the messageId query param).
        query: part.messageId ? { messageId: part.messageId } : undefined,
      });
    };
    
    const isBridgedMention = (part: any): boolean => !!bridgedMentionPlatform(part);
    
    const { getUser, getUserDisplayName } = useUserData();
    const mentionSuffix = (part: any): string | null => {
      if (isBridgedMention(part)) return null;
      const user = part?.userId ? getUser(part.userId).value : null;
      return mentionDisplayDomain(
        part,
        user ? { domain: user.domain, isLocal: user.isLocal } : null,
        runtimeConfig.domain as string,
      );
    };

    /** A user pill whose name would read as @everyone or @here shows the handle, unlike the role pill. */
    const readsAsMassMention = (part: any): boolean => {
      if (!part?.userId || isBridgedMention(part)) return false;
      return isMassMentionWord(getUserDisplayName(part.userId).value);
    };

    /** Host after such a handle: the remote one, or this instance's for a local everyone or here. */
    const massMentionHost = (part: any): string | null =>
      mentionSuffix(part) ?? (isMassMentionWord(part?.username) ? (runtimeConfig.domain as string) || null : null);

    const roleMentionName = (part: any): string => String(part?.roleName || t('message.unknownRole')).replace(/^@/, '');

    /** Role colour on every role pill, the default grey included: a person's pill is never coloured. */
    const roleMentionStyle = (part: any) => {
      const color = roleMentionColor(part?.roleColor);
      return { color, backgroundColor: color + '1a' };
    };

    const openRoleCard = ref<{ part: any; anchor: { left: number; top: number; bottom: number }; pill: HTMLElement } | null>(null);
    const closeRoleCard = () => {
      const pill = openRoleCard.value?.pill;
      openRoleCard.value = null;
      pill?.focus();
    };
    const toggleRoleCard = (part: any, event: MouseEvent) => {
      event.stopPropagation();
      if (openRoleCard.value?.part === part) {
        closeRoleCard();
        return;
      }
      const pill = event.currentTarget as HTMLElement;
      const box = pill.getBoundingClientRect();
      openRoleCard.value = { part, anchor: { left: box.left, top: box.top, bottom: box.bottom }, pill };
    };

    const getMentionTooltip = (part: any): string => {
      const bridged = bridgedMentionPlatform(part);
      if (bridged) return bridgedMentionTitle(part, bridged);
      if (readsAsMassMention(part)) {
        const host = massMentionHost(part);
        return host ? `@${part.username}@${host}` : `@${part.username}`;
      }
      const suffix = mentionSuffix(part);
      if (suffix) {
        return `@${part.username}@${suffix}`;
      }
      return part?.username || '';
    };
    
    const handleMentionClick = (part: any, event: MouseEvent) => {
      event.stopPropagation();

      const bridged = bridgedMentionPlatform(part);
      if (bridged) {
        if (part.userId) emit('show-user-profile', `${bridged}:${part.userId}`, event);
        return;
      }

      // Local profile already cached: pass UUID.
      if (part.userId) {
        emit('show-user-profile', part.userId, event);
        return;
      }

      // Federated user we don't know yet: pass the handle so MessageDisplay
      // can resolve it via activityPubService.getUserByHandle.
      if (part.username) {
        const handle = part.domain
          ? `${part.username}@${part.domain}`
          : part.username;
        emit('show-user-profile', handle, event);
      }
    };

    // Stops the spinner once the parent's decrypt attempt settles, success or
    // failure. The 5s timeout below covers paths that never fire the event.
    const handleDecryptFinished = (event: Event) => {
      const detail = (event as CustomEvent).detail as { messageId?: string } | undefined;
      if (detail?.messageId === props.messageId) {
        decrypting.value = false;
      }
    };
    onMounted(() => {
      window.addEventListener('harmony-decrypt-finished', handleDecryptFinished);
    });
    onUnmounted(() => {
      window.removeEventListener('harmony-decrypt-finished', handleDecryptFinished);
    });

    const handleDecryptClick = (event: MouseEvent) => {
      event.stopPropagation();
      if (decrypting.value) return;

      debug.log('Click to decrypt message:', props.messageId);
      decrypting.value = true;

      emit('decrypt-message', props.messageId);

      // Fallback reset (in case the finished event never fires)
      setTimeout(() => {
        decrypting.value = false;
      }, 5000);
    };

    // The message's media in the media viewer, opened at `key` (chatMediaKey, or an embed's
    // media URL); a key outside the list opens as a lone image. `origin` is the inline player
    // the viewer takes over.
    const lightboxHelpers: ChatLightboxHelpers = {
      source: (part) => mediaPartSource(part),
      imageAlt: (part) => imageAltText(part),
      videoAlt: (part) => (typeof part.altText === 'string' ? part.altText.trim() : ''),
      excluded: (part) => {
        const url = part.url || '';
        return isStickerMedia(url) || isAiEmojiMedia(url) || !!mediaPartGone(part) || isHiddenSpoiler(part);
      },
      embedMedia: (part) => embedMedia(part),
      get gifAlt() {
        return t('messageA11y.image.gif');
      },
    };
    const openMedia = async (key: string, origin?: HTMLMediaElement | null) => {
      if (!key) return;
      const privateParts = chatLightboxEntries(displayContent.value, lightboxHelpers)
        .map((entry) => entry.part)
        .filter((part) => isPrivateMediaPart(part));
      if (privateParts.length) await ensureMediaPartSources(privateParts);
      const entries = chatLightboxEntries(displayContent.value, lightboxHelpers);
      const index = entries.findIndex((entry) => entry.key === key);
      if (index < 0) {
        openLightbox([{ url: key, type: 'image', alt: t('messageA11y.image.noDescription') }], 0);
        return;
      }
      // One sound at a time: the message's other players pause; the viewer pauses `origin` itself.
      rootRef.value?.querySelectorAll('video').forEach((video) => {
        if (video !== origin && !video.muted) video.pause();
      });
      openLightbox(entries.map((entry) => entry.media), index, { origin: origin ?? null });
    };

    return {
      rootRef,
      roleMenu,
      instanceDomain,
      soleDriveLink,
      soleGifLink,
      openMedia,
      chatMediaKey,
      nativeVideoControls,
      mediaPartGone,
      onTextKeydown,
      onContentClick,
      onEmojiPointerOver,
      onEmojiPointerOut,
      bindEmojiPart,
      imageAltText,
      channelMentionHref,
      chatLink,
      openChatLink,
      isHiddenSpoiler,
      revealMediaSpoiler,
      isCoveredLink,
      revealLinkSpoiler,
      revealTextSpoiler,
      displayContent,
      onAttachmentMediaError,
      getEmojiUrl,
      localEditableContent,
      editableFiles,
      removeEditFile,
      isEditFileImage,
      isEditFileVideo,
      editRichEditorRef,
      t,
      floatingVideos,
      bindVideoContainer,
      handleSaveEdit,
      handleCancelEdit,
      handleKeyDown,
      isMobileEdit,
      handleRichEditorUpdate,
      handleEditCursorPositionChanged,
      emojiPartToken,
      autoResizeEditArea,
      autoSuggest,
      handleSuggestionSelect,
      imageLoadedState,
      handleImageLoad,
      handleEmojiLoadError,
      handleEmbedLoad,
      handleVideoPlay,
      isImageUrl,
      isVideoUrl,
      showsPreview,
      shownUrl,
      shownLinkLabel,
      isMaskedUrlPart,
      maskedUrls,
      isAudioUrl,
      sanitizeUrl,
      formatFileSize,
      formatMentionDisplay,
      renderTextContent,
      renderTextSegments,
      textSegmentsAt,
      marksAt,
      renderGroups,
      handleHashtagClick,
      handleChannelMentionClick,
      handleMentionClick,
      isBridgedMention,
      bridgedMentionPlatform,
      bridgedMentionName,
      mentionSuffix,
      readsAsMassMention,
      massMentionHost,
      roleMentionName,
      roleMentionStyle,
      openRoleCard,
      closeRoleCard,
      toggleRoleCard,
      getMentionTooltip,
      resolveEmbedPayload,
      embedMedia,
      onEmbedMediaError,
      decrypting,
      handleDecryptClick,
      // GIF favorites
      hoveredImageUrl,
      isAnimatedImage,
      isKlipyMedia,
      showKlipyWatermark,
      displayMediaUrl,
      mediaSrc,
      namedMediaSrc,
      fileDownloadHref,
      downloadFilePart,
      onDriveMediaError,
      mediaLoadKey,
      hasUpload,
      mediaPartFileName,
      isPrivateMediaPart,
      klipyWatermarkHref,
      activateStoppedLink,
      klipyWatermarkLogoUrl,
      isStickerMedia,
      isAiEmojiMedia,
      isGifFavorited,
      toggleGifFavorite,
      requestRemoveAttachment,
      showRemoveAttachmentConfirm,
      removeAttachmentConfirmMounted,
      cancelRemoveAttachment,
      confirmRemoveAttachment,
    };
  }
});
</script>

<style scoped>
.unified-content {
  line-height: 1.375;
  word-wrap: break-word;
  overflow-wrap: break-word;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
  display: inline;
}

/* Display mode container. Its direction is its text's first strong character's, as the
   composer's dir="auto": an Arabic or Hebrew message keeps its punctuation at its end. */
.content-display {
  display: inline;
  unicode-bidi: plaintext;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

/* Unverified-author badge: shown when a decrypted message lacks a verifiable
 * sender signature (Megolm v2 sender binding). Inline, so it sits beside the
 * message content without disrupting layout. */
.unverified-author-badge {
  display: inline-block;
  margin-right: 6px;
  padding: 0 6px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--warning);
  background: color-mix(in srgb, var(--warning) 10%, transparent);
  border: 1px dashed color-mix(in srgb, var(--warning) 55%, transparent);
  border-radius: 3px;
  cursor: help;
  vertical-align: 1px;
}

/* Text content styling */
.text-content {
  color: var(--text-primary);
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

/* .md-mark: the same elements drawn around a link, mention or emoji (InlineMarks). The
   design-system reset gives every element font-weight: normal, so bold names the descendants. */
.text-content :deep(.md-bold),
.content-display :deep(.md-mark.md-bold),
.content-display :deep(.md-mark.md-bold *) {
  font-weight: bold;
  color: var(--text-primary);
}

.text-content :deep(.md-italic),
.content-display :deep(.md-mark.md-italic) {
  font-style: italic;
}

.text-content :deep(.md-strikethrough),
.content-display :deep(.md-mark.md-strikethrough) {
  text-decoration: line-through;
  opacity: 0.6;
}

.text-content :deep(.md-underline),
.content-display :deep(.md-mark.md-underline) {
  text-decoration: underline;
}

/* Covered until clicked; text and inline emoji stay invisible. */
.text-content :deep(.md-spoiler),
.content-display :deep(.md-mark.md-spoiler) {
  background: var(--text-primary);
  color: transparent;
  border-radius: 3px;
  padding: 0 2px;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}

.text-content :deep(.md-spoiler:not(.revealed) img),
.text-content :deep(.md-spoiler:not(.revealed) .md-code),
.content-display :deep(.md-mark.md-spoiler:not(.revealed) > *) {
  visibility: hidden;
}

.text-content :deep(.md-spoiler.revealed),
.content-display :deep(.md-mark.md-spoiler.revealed) {
  background: var(--background-modifier-hover, rgba(127, 127, 127, 0.18));
  color: inherit;
  cursor: text;
}

.text-content :deep(.md-code),
.content-display :deep(.md-mark.md-code) {
  background-color: var(--background-tertiary);
  border-radius: 3px;
  padding: 2px 4px;
  font-family: 'Monaco', 'Consolas', 'Courier New', monospace;
  font-size: 0.85em;
}

.text-content :deep(.md-blockquote),
.content-display :deep(.md-mark.md-blockquote) {
  border-left: 4px solid var(--text-muted);
  padding: 2px 0 2px 12px;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
  margin: 2px 0;
  color: var(--text-secondary);
}

/* Text inside a lifted quote takes the quote's colour. */
.content-display :deep(.md-mark.md-blockquote .text-content) {
  color: inherit;
}

.text-content :deep(.md-blockquote + .md-blockquote),
.text-content :deep(.md-blockquote br + .md-blockquote) {
  margin-top: 0;
}

.text-content :deep(.md-greentext),
.content-display :deep(.md-mark.md-greentext) {
  color: #789922;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

/* Code blocks are handled by the CodeBlock component */

/* URL links */
.url-link {
  color: var(--text-link);
  text-decoration: none;
  overflow-wrap: anywhere;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

.url-link:hover {
  text-decoration: underline;
}

/* A label is laid out apart from the text around it: no override or mark outside it reorders
   it, and its direction is its own first strong character's (dir="auto"). */
.url-link--masked {
  unicode-bidi: isolate;
}

/* Keyboard focus names a masked link's destination; hover has the title. */
.url-link--masked:focus-visible::after {
  content: ' (' attr(data-href) ')';
  color: var(--text-muted);
}

.chat-link-thread {
  display: inline-block;
  max-width: 32ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  text-decoration: inherit;
}

/* Mentions, hashtags and names are buttons (channel references links) set in
   the text flow. */
button.mention,
button.hashtag,
button.system-username,
button.encrypted-click-target {
  border: none;
  font: inherit;
  line-height: inherit;
  text-align: inherit;
}

button.system-username,
button.encrypted-click-target {
  padding: 0;
  background: none;
}

button.encrypted-click-target {
  color: inherit;
}

a.channel-mention {
  text-decoration: none;
}

.mention:focus-visible,
.hashtag:focus-visible,
.system-username:focus-visible,
.encrypted-click-target:focus-visible,
.text-content :deep(.md-spoiler:focus-visible),
.content-display :deep(.md-mark.md-spoiler:focus-visible) {
  outline: 2px solid var(--border-focus);
  outline-offset: 1px;
}

/* Keyboard opener of the lightbox; pointer input reaches the image beneath. */
.media-open {
  position: absolute;
  inset: 0;
  z-index: 1;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  pointer-events: none;
}

.media-open:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: 2px;
}

/* User mentions */
.mention {
  background-color: var(--harmony-primary-alpha);
  border-radius: 3px;
  padding: 0 2px;
  font-weight: 500;
  cursor: pointer;
  color: var(--text-link);
  display: inline-block;
  transition: background-color 0.2s ease;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

.mention:hover {
  background-color: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

.role-mention {
  font-weight: 600;
  cursor: pointer;
}

.role-mention:hover {
  filter: brightness(1.15);
}

/* Hashtag styling */
.hashtag {
  background-color: var(--harmony-primary-alpha);
  border-radius: 3px;
  padding: 0 2px;
  cursor: pointer;
  font-weight: 500;
  color: var(--text-link);
  display: inline-block;
  transition: background-color 0.2s ease;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

.hashtag:hover {
  background-color: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

/* Emoji styling */
.emoji-icon,
:deep(.inline-emoji) {
  width: auto;
  max-width: 120px;
  height: 24px;
  vertical-align: middle;
  margin: 0 1px;
}

.emoji-icon.single,
:deep(.inline-emoji.single) {
  height: 64px;
  max-width: 64px;
}

.emoji-fallback,
:deep(.emoji-fallback) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  vertical-align: middle;
  color: var(--text-muted);
  opacity: 0.5;
}

.emoji-fallback svg,
:deep(.emoji-fallback svg) {
  width: 100%;
  height: 100%;
}

:deep(.native-emoji.single) {
  font-size: 3em;
  line-height: 3.5rem;
}

/* Media containers: block line-break in inline message flow; inner frame shrink-wraps for overlays */
.media-container {
  display: block;
  margin: 4px 0;
  max-width: 100%;
}

.media-frame {
  display: inline-block;
  position: relative;
  max-width: min(400px, 100%);
  vertical-align: top;
}

.media-frame.media-spoiler {
  overflow: hidden;
  border-radius: 8px;
}

.media-frame.media-spoiler img,
.media-frame.media-spoiler video {
  filter: blur(44px);
  pointer-events: none;
}

.media-spoiler-cover {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: rgba(0, 0, 0, 0.35);
  color: #fff;
  font-weight: 700;
  font-size: 0.8rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  cursor: pointer;
}

.image-container {
  max-width: 100%;
}

.content-image {
  display: block;
  width: auto;
  max-width: min(400px, 100%);
  height: auto;
  max-height: 300px;
  border-radius: 8px;
  cursor: pointer;
}

/* Stickers render small and inline with no lightbox affordance or hover zoom. */
.sticker-container .media-frame {
  max-width: 160px;
}

.sticker-image {
  max-width: 160px;
  max-height: 160px;
  border-radius: 0;
  cursor: default;
}

/* Klipy AI emoji render at jumbo-emoji size, like a single custom emoji. */
.ai-emoji-container .media-frame {
  max-width: 64px;
}

.ai-emoji-image {
  max-width: 64px;
  max-height: 64px;
  border-radius: 0;
  cursor: default;
}

/* GIF Favorite Button */
.gif-favorite-button {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 28px;
  height: 28px;
  box-sizing: border-box;
  background: rgba(0, 0, 0, 0.5);
  border: none;
  padding: 0;
  border-radius: 4px;
  cursor: pointer;
  opacity: 0;
  transition: all 0.15s ease;
  color: var(--text-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  z-index: 10;
  pointer-events: none;
}

.gif-favorite-button.visible {
  opacity: 1;
  pointer-events: auto;
}

.gif-favorite-button:hover {
  background: rgba(0, 0, 0, 0.9);
}

.gif-favorite-button.favorited {
  color: var(--warning);
}

/* KLIPY attribution watermark - official logo, fades in on hover. Top-left: the bottom edge
   holds a clip's player controls, the top-right corner the favorite, pop-out and remove
   buttons. Klipy's guidelines (docs.klipy.com/attribution) make it optional and set no
   position. */
.klipy-watermark {
  position: absolute;
  top: 8px;
  left: 8px;
  display: block;
  line-height: 0;
  text-decoration: none;
  opacity: 0;
  transition: opacity 0.15s ease;
  pointer-events: none;
  z-index: 10;
  user-select: none;
}

.klipy-watermark-logo {
  display: block;
  height: 14px;
  width: auto;
}

.klipy-watermark.visible {
  opacity: 0.85;
  pointer-events: auto;
}

.klipy-watermark:hover {
  opacity: 1;
}

.video-container {
  max-width: 100%;
}

.content-video {
  display: block;
  width: auto;
  max-width: min(400px, 100%);
  height: auto;
  max-height: 300px;
  border-radius: 8px;
  background-color: #000;
}

/* Media skeletons */
.media-skeleton {
  border-radius: 8px;
  background-color: var(--background-quaternary);
  background-image: linear-gradient(
    90deg,
    transparent 0%,
    rgba(255, 255, 255, 0.04) 50%,
    transparent 100%
  );
  background-size: 200% 100%;
  animation: skeleton-shimmer 1.8s ease-in-out infinite;
}

.image-skeleton {
  display: block;
  width: 200px;
  height: 150px;
}

@keyframes skeleton-shimmer {
  0% {
    background-position: 100% 0;
  }
  100% {
    background-position: -100% 0;
  }
}

.media-hidden-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 400px;
  margin: 4px 0;
  padding: 8px 12px;
  border-radius: 8px;
  background-color: var(--background-tertiary);
  color: var(--text-muted);
  font-size: 0.875rem;
}

/* File attachments */
.file-attachment {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  background-color: var(--background-tertiary);
  border-radius: 8px;
  margin: 4px 0;
  max-width: 400px;
}

.audio-container {
  position: relative;
}

.file-icon {
  flex-shrink: 0;
  color: var(--text-secondary);
}

.file-name {
  color: var(--text-link);
  text-decoration: none;
  font-weight: 500;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

.file-name:hover {
  text-decoration: underline;
}

.file-size {
  color: var(--text-secondary);
  font-size: 0.875rem;
  white-space: nowrap;
}

/* Edit interface styles */
.edit-container {
  width: 100%;
}

/* The message text's size and line height (.unified-content: --message-font-size, 1.375).
   Two classes outrank RichTextEditor's own .rich-text-editor rule (1rem), whatever order the
   two stylesheets load in. */
.edit-container .edit-textarea {
  font-size: inherit;
  line-height: inherit;
}

.edit-textarea {
  width: 100%;
  min-height: 40px;
  max-height: 200px;
  padding: 8px 12px;
  border: 1px solid var(--border-color);  
  border-radius: 8px;
  background-color: var(--background-secondary-alpha);
  color: var(--text-secondary);
  font-family: inherit;
  resize: none;
  outline: none;
  box-sizing: border-box;
  overflow-y: auto;
  transition: border-color 0.15s ease-in-out;
}

.edit-textarea:focus {
  border-color: var(--harmony-primary);
  background-color: var(--background-tertiary-alpha);
}

.edit-textarea::placeholder {
  color: var(--text-secondary);
}

.edit-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

.edit-attachment {
  position: relative;
  width: 72px;
  height: 72px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border-color);
  background-color: var(--background-tertiary);
  flex-shrink: 0;
}

.edit-attachment-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.edit-attachment-file {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px;
  color: var(--text-secondary);
}

.edit-attachment-name {
  font-size: 10px;
  line-height: 1.2;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.edit-attachment-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 50%;
  background-color: rgba(0, 0, 0, 0.65);
  color: #fff;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s ease, background-color 0.12s ease;
}

.edit-attachment:hover .edit-attachment-remove {
  opacity: 1;
}

.edit-attachment-remove:hover {
  background-color: var(--error);
}

/* Touch devices: remove button is always visible (no hover). */
@media (hover: none) {
  .edit-attachment-remove {
    opacity: 1;
  }
}

.edit-actions {
  margin-top: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

.edit-hint {
  font-size: 12px;
  color: var(--text-secondary);
}

.edit-action {
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  color: var(--text-link);
  cursor: pointer;
  font-weight: 500;
}

.edit-action:hover {
  text-decoration: underline;
}

.edit-actions--buttons {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.edit-button {
  min-height: 36px;
  padding: 0 16px;
  border: none;
  border-radius: var(--radius-sm);
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
}

.edit-button--cancel {
  background: var(--background-modifier-hover);
  color: var(--text-primary);
}

.edit-button--save {
  background: var(--harmony-primary-fill, var(--harmony-primary));
  color: var(--text-on-primary);
}

@media (max-width: 768px) {
  .media-frame {
    max-width: 100%;
  }

  .content-image,
  .content-video {
    max-width: 100%;
  }
}

/* System message specific styling */
.system-message-text {
  color: var(--text-secondary);
  font-style: italic;
  font-size: 14px;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

.system-message-content .system-message-text {
  color: inherit;
}

.system-username {
  font-weight: bold;
  color: var(--text-primary);
  cursor: pointer;
  transition: color 0.2s ease;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
}

.system-username:hover {
  color: var(--text-link);
  text-decoration: underline;
}

/* Mention styling */
.mention {
  color: var(--text-link);
  background-color: var(--harmony-primary-alpha);
  border-radius: 3px;
  padding: 0 2px;
  cursor: pointer;
  font-weight: 500;
  user-select: text;
  -webkit-user-select: text;
  -moz-user-select: text;
  -ms-user-select: text;
  transition: background-color 0.2s ease;
}

.mention:hover {
  background-color: var(--harmony-primary-alpha-strong);
  text-decoration: underline;
}

.mention .mention-domain {
  opacity: 0.7;
  margin-left: 1px;
}

/* A bridged person's pill: the platform badge follows the name. */
.mention.bridged-mention {
  padding: 0 4px;
}

.mention.federated-mention::after {
  content: '';
  display: inline-block;
  width: 12px;
  height: 12px;
  margin-left: 3px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='%2310b981' d='M17.9%2C17.39C17.64%2C16.59 16.89%2C16 16%2C16H15V13A1%2C1 0 0%2C0 14%2C12H8V10H10A1%2C1 0 0%2C0 11%2C9V7H13A2%2C2 0 0%2C0 15%2C5V4.59C17.93%2C5.77 20%2C8.64 20%2C12C20%2C14.08 19.2%2C15.97 17.9%2C17.39M11%2C19.93C7.05%2C19.44 4%2C16.08 4%2C12C4%2C11.38 4.08%2C10.79 4.21%2C10.21L9%2C15V16A2%2C2 0 0%2C0 11%2C18M12%2C2A10%2C10 0 0%2C0 2%2C12A10%2C10 0 0%2C0 12%2C22A10%2C10 0 0%2C0 22%2C12A10%2C10 0 0%2C0 12%2C2Z'/%3E%3C/svg%3E");
  background-size: contain;
  background-repeat: no-repeat;
  vertical-align: middle;
}

/* Encrypted glyph styles live in design-system.css */

.audio-filename {
  font-size: 0.875rem;
  color: var(--text-secondary);
  margin-bottom: 6px;
  font-weight: 500;
}

/* Permanently unrecoverable message: encrypted with a key that no longer
   exists. Muted, lock-prefixed, and not clickable - retrying can never
   succeed. */
.encrypted-unrecoverable {
  cursor: not-allowed;
  opacity: 0.55;
}

.encrypted-unrecoverable .unrecoverable-lock {
  margin-right: 4px;
  opacity: 0.8;
}

.encrypted-forged {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--error);
  background: color-mix(in srgb, var(--error) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--error) 45%, transparent);
  border-radius: 4px;
  cursor: help;
}
</style>
