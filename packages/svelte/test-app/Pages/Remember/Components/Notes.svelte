<script lang="ts">
  import { useRemember } from 'inertiax-svelte'

  const notes = useRemember({ text: '' }, 'Users/Notes')
</script>

<label>
  Notes
  <input type="text" bind:value={notes.text} />
</label>
