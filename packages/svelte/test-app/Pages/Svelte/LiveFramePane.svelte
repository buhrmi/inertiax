<script lang="ts">
  import { useFrameRouter } from 'inertiax-svelte'
  import { onMount } from 'svelte'

  let { name, count }: { name: string; count: string } = $props()
  const router = useFrameRouter()
  let events = $state(0)
  let eventFrame = $state('')
  let cancel = $state(false)

  onMount(() =>
    router.on('live', (event) => {
      events++
      eventFrame = event.detail.frame
      if (cancel) return false
    }),
  )
</script>

<div data-testid="pane-name">{name}</div>
<div data-testid="pane-count">{count}</div>
<div data-testid="pane-events">{events}:{eventFrame}</div>
<button onclick={() => (cancel = !cancel)}>Toggle cancel</button>
<button onclick={() => router.get('/live-frames/empty')}>Leave frame</button>
