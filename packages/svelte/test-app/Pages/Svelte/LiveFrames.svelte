<script lang="ts">
  import { createRouter, Frame, router } from 'inertiax-svelte'
  import { onMount } from 'svelte'

  let { count }: { count: string } = $props()
  let first = $state(true)
  let second = $state(true)
  let events = $state(0)
  let eventFrame = $state('')
  const firstRouter = createRouter('live-first')

  onMount(() =>
    router.on('live', (event) => {
      events++
      eventFrame = event.detail.frame
    }),
  )
</script>

<div data-testid="top-count">{count}</div>
<div data-testid="top-events">{events}:{eventFrame}</div>
<button onclick={() => (first = !first)}>Toggle first frame</button>
<button onclick={() => (second = !second)}>Toggle second frame</button>
<section data-testid="first">
  {#if first}<Frame id="live-first" router={firstRouter} src="/live-frames/pane/first" />{/if}
</section>
<section data-testid="second">
  {#if second}<Frame id="live-second" src="/live-frames/pane/second" />{/if}
</section>
