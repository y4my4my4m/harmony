<template>
  <MessagesSquare class="icon-component" :size="24" :stroke-width="2" />
</template>

<script lang="ts">
import { defineComponent } from 'vue';
import { MessagesSquare } from 'lucide-vue-next';

export default defineComponent({
  name: 'ForumIcon',
  components: { MessagesSquare },
});
</script>

<style scoped>
.icon-component {
  color: currentColor;
}
</style>
