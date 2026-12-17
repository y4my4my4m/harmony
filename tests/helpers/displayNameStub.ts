import { defineComponent, h } from 'vue'

/**
 * DisplayName for component tests that mount without its stores: the name as its fallback text, in
 * `span.display-name`, with the props it was given as data attributes.
 */
export const DisplayNameStub = defineComponent({
  name: 'DisplayName',
  props: {
    userId: { type: String, default: null },
    fallback: { type: String, default: '' },
    color: { type: String, default: null },
    colored: Boolean,
    serverId: { type: String, default: null },
    truncate: Boolean,
  },
  setup: (props) => () => h('span', {
    class: 'display-name',
    'data-user-id': props.userId ?? undefined,
    'data-colored': props.colored ? 'true' : undefined,
    style: props.color ? { color: props.color } : undefined,
  }, props.fallback),
})
