/* eslint-env node */
//A person's name in template text is DisplayName (src/components/DisplayName.vue): it draws custom
//and unicode emoji, and with `colored` the name colour (useNameColor). Text interpolation of a
//display name prints `:shortcodes:` raw and leaves the colour to each caller. Attributes (aria-label,
//title, alt) take plain text and are out of scope.
//
//Names are matched by what they are called: the calls, members and identifiers below. A name
//under another key passes; tests/unit/lintNames.test.ts holds one fixture per shape.
const mustache = 'VElement > VExpressionContainer'
const message = 'A name in template text goes through <DisplayName> (custom emoji, name colour). See CONTRIBUTING.md, "Names".'
//A bot drawn as an author is a user cache entry (userDataService.ensureBotsLoaded, getUser): one
//cache, batched with profiles. Only bot management reads the bots table, as a table or embedded
//in another table's select (`bot:bots(...)`, `bots!fk(...)`).
const botsMessage = 'Bot names and avatars come from the user cache (userDataService.ensureBotsLoaded, getUser), not the bots table. See CONTRIBUTING.md, "Names".'
//`bots(` or `bots!hint(` where a PostgREST select names an embedded resource: at the start, or
//after a comma, a space or an alias colon.
const botsEmbed = '/(^|[\\s,:])bots(![\\w!]+)?\\(/'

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
            selector: `${mustache} MemberExpression[property.name=/^(displayName|displayname|actorName|authorName|author_name|senderName|target_name)$|(^|_)display_name$|DisplayName$/]`,
            message
          },
          {
            selector: `${mustache} Identifier[name=/^(displayName|actorName|authorName|senderName|userName)$|DisplayName$/]`,
            message
          },
          //`author.name`, `quote.author.name`: the name of whatever is called an author.
          {
            selector: `${mustache} MemberExpression[property.name='name'][object.name=/^author$|Author$/]`,
            message
          },
          {
            selector: `${mustache} MemberExpression[property.name='name'][object.property.name=/^author$|Author$/]`,
            message
          }
        ]
      }
    },
    {
      files: ['src/**/*.ts', 'src/**/*.vue'],
      excludedFiles: ['src/components/settings/**', '**/__tests__/**', 'src/**/*.test.ts'],
      rules: {
        //`// eslint-disable-next-line no-restricted-syntax -- reason` marks a read that draws no bot.
        'no-restricted-syntax': ['error',
          { selector: "CallExpression[callee.property.name='from'][arguments.0.value='bots']", message: botsMessage },
          { selector: `Literal[value=${botsEmbed}]`, message: botsMessage },
          { selector: `TemplateElement[value.raw=${botsEmbed}]`, message: botsMessage }
        ]
      }
    }
  ]
}
