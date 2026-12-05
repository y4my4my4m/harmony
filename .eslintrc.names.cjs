/* eslint-env node */
//A person's name in template text is DisplayName (src/components/DisplayName.vue): it draws custom
//and unicode emoji, and with `colored` the name colour (useNameColor). Text interpolation of a
//display name prints `:shortcodes:` raw and leaves the colour to each caller. Attributes (aria-label,
//title, alt) take plain text and are out of scope.
const mustache = 'VElement > VExpressionContainer'
const message = 'A name in template text goes through <DisplayName> (custom emoji, name colour). See CONTRIBUTING.md, "Names".'
//A bot drawn as an author is a user cache entry (userDataService.ensureBotsLoaded, getUser): one
//cache, batched with profiles. Only bot management reads the bots table.
const botsMessage = 'Bot names and avatars come from the user cache (userDataService.ensureBotsLoaded, getUser), not the bots table. See CONTRIBUTING.md, "Names".'

module.exports = {
  root: true,
  parser: require.resolve('vue-eslint-parser'),
  parserOptions: {
    parser: require.resolve('@typescript-eslint/parser'),
    ecmaVersion: 'latest',
    sourceType: 'module',
    extraFileExtensions: ['.vue']
  },
  //Plugins of .eslintrc.cjs load with their rules off, so inline directives naming them resolve.
  plugins: ['vue', 'unused-imports', '@typescript-eslint', '@intlify/vue-i18n'],
  ignorePatterns: ['src/components/demo/**', 'src/components/debug/**'],
  overrides: [
    {
      files: ['src/**/*.vue'],
      excludedFiles: ['src/components/DisplayName.vue'],
      rules: {
        //Template comments `<!-- eslint-disable-next-line ... -- reason -->` mark text that is not a name.
        'vue/comment-directive': 'error',
        'vue/no-restricted-syntax': ['error',
          {
            selector: `${mustache} CallExpression[callee.name=/^(getUserDisplayName|getAuthorDisplayName|botName|authorName|getDisplayName)$/]`,
            message
          },
          {
            selector: `${mustache} CallExpression[callee.property.name=/^(getUserDisplayName|getAuthorDisplayName)$/]`,
            message
          },
          {
            selector: `${mustache} MemberExpression[property.name=/^(displayName|displayname|actorName|authorName|author_name|senderName)$|(^|_)display_name$|DisplayName$/]`,
            message
          },
          {
            selector: `${mustache} Identifier[name=/^(displayName|actorName|authorName|senderName|userName)$|DisplayName$/]`,
            message
          }
        ]
      }
    },
    {
      files: ['src/**/*.ts', 'src/**/*.vue'],
      excludedFiles: ['src/components/settings/**', '**/__tests__/**', 'src/**/*.test.ts'],
      rules: {
        'no-restricted-syntax': ['error',
          { selector: "CallExpression[callee.property.name='from'][arguments.0.value='bots']", message: botsMessage }
        ]
      }
    }
  ]
}
