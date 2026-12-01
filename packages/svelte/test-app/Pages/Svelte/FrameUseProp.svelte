<script lang="ts">
  import { Frame, useProp } from 'inertiax-svelte'

  const users = useProp<string>('users')
</script>

<div data-testid="outer-users">{users.value} / {users.loading}</div>
<section data-testid="first-frame">
  <Frame id="use-prop-first" src="/use-prop" />
</section>
<section data-testid="second-frame">
  <Frame id="use-prop-second" src="/use-prop" />
</section>
